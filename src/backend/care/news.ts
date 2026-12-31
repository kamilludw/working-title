import { Clock, Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  askedAt,
  askedAtWork,
  type Item,
  isActive,
  isChecking,
  mayGoOn,
  type Thread,
  type ThreadId,
} from '../../shared/domain.ts'
import { mayGoOnAlone, waitsOf } from '../../shared/limits.ts'
import { isUnseenNotice } from '../../shared/memoryIndex.ts'
import type { Rejected } from '../../shared/rejected.ts'
import { STARTED_BECAUSE } from '../../shared/schedule.ts'
import { HELD_BACK } from '../Driver.ts'
import { compareRequest, verdictIn } from '../draft/prompt.ts'
import { makeWriter } from '../draft/write.ts'
import { Preferences } from '../Preferences.ts'
import { type Planned, type Said, Schedules } from '../Schedules.ts'
import { type Finished, Threads } from '../Threads.ts'

type Items = ReadonlyArray<Item>

/** What the first turn of a run came to. Null when nobody can tell. */
const saidIn = ({ state }: Thread, items: Items, ended: Finished['ended']): Said | null => {
  if (ended === 'failed' && state._tag === 'Failed')
    return { _tag: 'Failed', why: state.obstacle?._tag ?? state.reason }
  const last = items.findLast(({ content }) => content._tag === 'AgentMessage')?.content
  return ended === 'done' && last?._tag === 'AgentMessage' && last.text.trim() !== ''
    ? { _tag: 'Report', text: last.text }
    : null
}

/** Whether a run did no more than look, so that its report is all there is to know. `known`: the run they were told of. */
const isOnlyReport = (items: Items, known: Items) =>
  items.filter(({ content }) => content._tag === 'UserMessage').length <= 1 &&
  !items.some(({ content, status }) => {
    if (content._tag === 'Notice') {
      // Why it failed is compared itself.
      if (status === 'failed') return false
      // These name numbers, which each run can change.
      if (isUnseenNotice(content.text) || content.text.startsWith(STARTED_BECAUSE)) return false
      if (content.news || content.text.startsWith(HELD_BACK)) return true
      // Such as a connector that needs a sign-in, which every run says.
      return !known.some((item) => item.content._tag === 'Notice' && item.content.text === content.text)
    }
    if (content._tag === 'AgentMessage') return content.asks !== undefined || content.replies !== undefined
    if (content._tag === 'FileChange') return status === 'completed'
    if (content._tag === 'Check') return status !== 'completed'
    return ['Answers', 'Proposal', 'Sent', 'Did', 'ThrownAway'].includes(content._tag)
  })

/** The first message is the schedule's, though it counts as the user's elsewhere. */
const hasTheirWords = (items: Items) =>
  items
    .slice(items.findIndex(({ content }) => content._tag === 'UserMessage') + 1)
    .some(({ content }) => content._tag === 'Answers' || (content._tag === 'UserMessage' && content.by === undefined))

/** One that is compared with what the user was told last. */
interface Run {
  readonly schedule: Planned
  readonly told: NonNullable<Planned['past']['told']>
}

/** Tells the user what is new in a scheduled chat, and puts away those that say what the user knows. */
export const makeNews = Effect.fnUntraced(function* ({
  goesOn,
  isTended,
  itemsOf,
}: {
  /** Ends when a chat works again, or is put away. */
  readonly goesOn: (id: ThreadId) => Effect.Effect<unknown>
  /** Whether the user switched something on in it. */
  readonly isTended: (id: ThreadId) => boolean
  readonly itemsOf: (id: ThreadId) => Effect.Effect<Items, Rejected>
}) {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const schedules = yield* Schedules
  const preferences = yield* Preferences
  const write = yield* makeWriter

  const comparing = (id: ThreadId): Run | null => {
    const schedule = schedules.goingIn(id)
    const told = schedule?.past.told
    const how = schedule?.last?.how
    return schedule && told && how?._tag === 'Going' && how.compares ? { schedule, told } : null
  }
  /** The user has heard of it unless it is another one, which `end` says. */
  const mayBeKnown = ({ id }: Pick<Thread, 'id'>) => comparing(id)?.told.said._tag === 'Failed'

  const isKept = Effect.fnUntraced(function* (thread: Thread) {
    const { background, id, pinned, queue, timer, worktree } = thread
    if (pinned || queue.length > 0 || background.length > 0 || timer !== null || worktree !== null || isTended(id))
      return true
    // It goes with its chat.
    const tied = yield* Effect.orDie(
      sql`SELECT 1 FROM follow_ups WHERE threadId = ${id} UNION SELECT 1 FROM lookouts WHERE threadId = ${id}
        UNION SELECT 1 FROM set_aside WHERE threadId = ${id} AND NOT isShown`,
    )
    if (tied.length > 0 || (yield* threads.isNeeded(id))) return true
    const items = yield* itemsOf(id)
    // The message for that is queued at the same moment as this looks.
    const waits = waitsOf((yield* preferences.current).limits)
    const goesOnLater = mayGoOnAlone(thread, items, waits, yield* Clock.currentTimeMillis)
    return goesOnLater || hasTheirWords(items)
  })

  const tellNews = Effect.fnUntraced(function* (id: ThreadId, said: Said | null) {
    const shown: Array<ThreadId> = []
    for (const earlier of schedules.goingIn(id)?.past.shown ?? []) {
      const thread = yield* Effect.orElseSucceed(threads.findThread(earlier), () => null)
      if (thread === null || thread.archived) continue
      const { state, unread, unreadFrom } = thread
      const isOpen = unread !== null || unreadFrom !== null || threads.isLookedAt(earlier)
      const isAtWork = isActive(state) || mayGoOn(state) || askedAt(state) !== null
      if (isOpen || isAtWork || (yield* isKept(thread))) shown.push(earlier)
      else yield* threads.archive(earlier, true)
    }
    const mayBeSilent = mayBeKnown({ id }) || said?._tag === 'Failed'
    yield* schedules.note(id, ({ last, past }) => ({
      last: last && { ...last, how: { _tag: 'Told' } },
      past: { ...past, shown: [...shown, id], told: last && said ? { threadId: id, at: last.at, said } : past.told },
    }))
    // Those that fail leave it to this. At the end of a good turn `settle` does it.
    const { state, unread } = yield* threads.findThread(id)
    if (mayBeSilent && !isChecking(state) && unread === null) yield* threads.markUnread(id)
  })

  const putAway = Effect.fnUntraced(function* (id: ThreadId, { schedule, told }: Run, isBlind: boolean) {
    const how = { _tag: isBlind ? ('Blind' as const) : ('Same' as const), since: told.at }
    // They see it, so it waits for the next news.
    const isOpen = threads.isLookedAt(id)
    yield* schedules.note(id, ({ last, past }) => ({
      last: last && { ...last, how },
      past: isOpen ? { ...past, shown: [...past.shown, id] } : { ...past, quiet: id },
    }))
    if (!isOpen) {
      yield* threads.archive(id, true)
      const { quiet } = schedule.past
      const before = quiet && (yield* Effect.orElseSucceed(threads.findThread(quiet), () => null))
      const mayGo = before?.archived && !threads.isLookedAt(before.id) && !(yield* threads.isLeaving(before.id))
      if (mayGo && !(yield* isKept(before))) yield* threads.deleteThread(before.id)
    }
    const first = isBlind ? yield* Effect.orElseSucceed(threads.findThread(told.threadId), () => null) : null
    if (first && !isActive(first.state)) yield* threads.setUnread(first.id, false)
  })

  const compare = Effect.fnUntraced(function* (id: ThreadId, said: Said, { schedule, told }: Run) {
    if (said._tag === 'Failed') return told.said._tag === 'Failed' && told.said.why === said.why ? 'blind' : 'news'
    if (told.said._tag === 'Failed') return 'news'
    const { message, projectId } = schedule
    return verdictIn(yield* write({ projectId, threadId: id }, compareRequest(message, told.said.text, said.text)))
  })

  const end = Effect.fnUntraced(function* (id: ThreadId, saidOf: (thread: Thread, items: Items) => Said | null) {
    if (schedules.goingIn(id) === null) return
    const thread = yield* threads.findThread(id)
    if (thread.archived) return
    // The whole report comes once the sign-in works.
    if (thread.queue.some(({ signIn }) => signIn !== undefined)) return
    const items = yield* itemsOf(id)
    const said = saidOf(thread, items)
    const run = comparing(id)
    const known = run ? yield* Effect.orElseSucceed(itemsOf(run.told.threadId), () => []) : []
    const verdict =
      run && said && isOnlyReport(items, known) && askedAt(thread.state) === null && !(yield* isKept(thread))
        ? yield* compare(id, said, run).pipe(
            Effect.raceFirst(Effect.as(goesOn(id), 'news' as const)),
            Effect.catch((error) => Effect.as(Effect.logWarning('a report was not compared', error), 'news' as const)),
          )
        : 'news'
    // Comparing took a while.
    const now = yield* threads.findThread(id)
    if (now.archived) return
    if (run && verdict !== 'news' && !isActive(now.state) && !(yield* isKept(now)))
      return yield* putAway(id, run, verdict === 'blind')
    yield* tellNews(id, said)
  })
  const endQuietly = (...all: Parameters<typeof end>) =>
    Effect.catchCause(end(...all), (cause) => Effect.logWarning('news of a schedule may be missing', cause))

  yield* schedules.unstarted.pipe(
    Stream.runForEach(({ threadId, why }) => endQuietly(threadId, () => ({ _tag: 'Failed', why }))),
    Effect.forkScoped({ startImmediately: true }),
  )
  // One that asked is told, also once it has its answer.
  yield* threads.workspace.pipe(
    Stream.runForEach((workspace) =>
      Effect.forEach(
        workspace.threads.filter(({ id, state }) => askedAtWork(state) !== null && comparing(id) !== null),
        ({ id }) =>
          schedules.note(id, ({ last }) => ({ last: last && { ...last, how: { _tag: 'Going', compares: false } } })),
        { discard: true },
      ),
    ),
    Effect.forkScoped,
  )

  return {
    /** Whether the end of a good turn isn't news yet. */
    decides: ({ id }: Pick<Thread, 'id'>) => comparing(id) !== null,
    mayBeKnown,
    /** Once a turn of a chat is over, before it is settled. */
    afterTurn: (id: ThreadId, ended: Finished['ended']) =>
      endQuietly(id, (thread, items) => saidIn(thread, items, ended)),
    /** The user ended what followed a good turn, so they have seen what it said. */
    seen: (id: ThreadId) =>
      schedules
        .note(id, ({ last }) => ({
          last: last?.how._tag === 'Going' ? { ...last, how: { _tag: 'Going', compares: false } } : last,
        }))
        .pipe(Effect.andThen(endQuietly(id, (thread, items) => saidIn(thread, items, 'done')))),
  }
})
