import { randomUUID } from 'node:crypto'
import { Clock, Effect, Option, Schedule, Semaphore, Stream } from 'effect'
import { type Item, ItemId, isActive, queuesForCheck, type Thread, type ThreadId } from '../../shared/domain.ts'
import { NIGHT } from '../../shared/keepGoing.ts'
import { besideSignIn } from '../../shared/limits.ts'
import { momentOf } from '../../shared/obstacleText.ts'
import type { Rejected } from '../../shared/rejected.ts'
import { makeSteady } from '../steady.ts'
import { Threads, type Work } from '../Threads.ts'
import type { CareStore } from './CareStore.ts'
import { mayBuildOn } from './fixing.ts'
import { firstNext, type Going, nextRound, roundsIn, type Why, wasShort } from './rounds.ts'

/** How long the agent is left alone once the app is back. */
const AFTER_START = 60_000

const clock = (now: number) => new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** What the agent gets each round. */
const roundText = ({ isGiven, until }: Going, now: number) =>
  `The app sends this. The user asked you to keep going${isGiven ? ` until ${momentOf(until)}` : ''}; it is ${clock(now)} now, and they may not be here to answer. Set no timer for that: the app sends you on.
Go on with what was asked for and isn’t done or checked yet. Where there is a choice, take what is easiest to undo.
If nothing of that is left, or only what the user has to decide, start no other work: begin your reply with the line “Nothing left.”, then at most three lines on what you chose for the user, what is unfinished and what you need from them.`

const REASONS: Record<Why, string> = {
  done: '',
  time: '',
  empty: ' The last two changed nothing.',
  limit: ' The plan limit lasts too long.',
  failed: ' An error ended it.',
}
export const endText = (why: Why, rounds: number, now: number) =>
  `Kept going until ${clock(now)}, ${rounds} ${rounds === 1 ? 'round' : 'rounds'}.${REASONS[why]}`

/** Sends the agents of chats on, round after round, for as long as the user wants. */
export const makeKeepGoing = Effect.fnUntraced(function* (
  store: CareStore,
  {
    hasChanged,
    isChecking,
    itemsOf,
    whenDone,
  }: {
    readonly hasChanged: (work: Work) => Effect.Effect<boolean, Rejected>
    readonly isChecking: (id: ThreadId) => boolean
    readonly itemsOf: (id: ThreadId) => Effect.Effect<ReadonlyArray<Item>, Rejected>
    /** Once nothing is left. The chat waits for this. */
    readonly whenDone: (id: ThreadId, going: Going) => Effect.Effect<unknown>
  },
) {
  const threads = yield* Threads
  /** So that nothing is sent once it was switched off. */
  const acting = yield* Semaphore.make(1)
  const goingOf = (id: ThreadId) => store.of(id).going
  const switchOff = (id: ThreadId) => Effect.andThen(store.save(id, { going: null }), threads.cancelLeave(id))

  const start = yield* Clock.currentTimeMillis
  for (const { going, threadId } of store.kept()) {
    const { next } = going
    // Whatever it waited for ended with the app, as did a turn.
    const at = Math.max(next._tag === 'At' ? next.at : 0, start + AFTER_START)
    yield* store.save(threadId, { going: { ...going, next: { _tag: 'At', at } } })
  }

  const tellWhy = Effect.fnUntraced(function* (id: ThreadId, going: Going, why: Why, more = '') {
    const text = endText(why, roundsIn(yield* itemsOf(id), going.since), yield* Clock.currentTimeMillis) + more
    // The user has heard of the first failure already.
    if (going.tries > 0 || (why !== 'limit' && why !== 'failed')) return yield* threads.tell(id, text)
    yield* threads.putItem(id, {
      id: ItemId.make(randomUUID()),
      status: 'completed',
      content: { _tag: 'Notice', text },
    })
  })

  const send = Effect.fnUntraced(function* (id: ThreadId, going: Going) {
    const { projectId, queue } = yield* threads.findThread(id)
    const [first] = besideSignIn(queue)
    // It goes by itself, and the turn after it leads here again.
    if (first?.at !== undefined) return
    yield* store.save(id, { going })
    yield* threads.letGoOn(id)
    const now = yield* Clock.currentTimeMillis
    const isChecked = store.of(id).fixingSince !== null && store.commandOf(projectId) !== null
    const mayGo = !isChecked || mayBuildOn(yield* itemsOf(id))
    yield* first && mayGo
      ? threads.sendQueued(id, undefined, true)
      : threads.sendTurn(id, roundText(going, now), [], 'keepGoing', undefined, going.since)
  })

  /** Does what is next in a chat whose agent does nothing. Whether it only waits, so that this is no end yet. */
  const go = Effect.fnUntraced(function* (thread: Thread, going: Going, now: number, failed = false) {
    const { id } = thread
    const items = yield* itemsOf(id)
    const round = items.findLast(({ content }) => content._tag === 'UserMessage')
    if (!round) return false
    const isEmpty =
      going.next._tag === 'AfterTurn' &&
      wasShort(items, going.since) &&
      !(yield* hasChanged({ threadId: id, since: round.id }).pipe(Effect.orElseSucceed(() => false)))
    const step = nextRound(going, thread, items, isEmpty, now, failed)
    if (step._tag === 'Stay') return true
    return yield* Effect.gen(function* () {
      // Finding out took a while.
      if (goingOf(id) !== going || isActive((yield* threads.findThread(id)).state)) return false
      switch (step._tag) {
        case 'Wait':
          yield* store.save(id, { going: step.going })
          return true
        case 'End':
          yield* switchOff(id)
          yield* tellWhy(id, going, step.why)
          if (step.why === 'done') yield* whenDone(id, going)
          return false
        case 'Send':
          yield* send(id, step.going).pipe(
            Effect.catch(({ message }) =>
              Effect.gen(function* () {
                // The user was faster.
                if (isActive((yield* threads.findThread(id)).state)) return
                yield* switchOff(id)
                yield* tellWhy(id, { ...going, tries: 1 }, 'failed', ` ${message}`)
              }),
            ),
          )
          return false
      }
    }).pipe(acting.withPermit, Effect.uninterruptible)
  })

  /** At the end of a turn, and of what followed it. */
  const afterTurn = Effect.fnUntraced(function* (
    id: ThreadId,
    next: Going['next'] = { _tag: 'AfterTurn' },
    failed = false,
  ) {
    const before = goingOf(id)
    const thread = yield* threads.findThread(id)
    if (!before || thread.archived || isActive(thread.state)) return false
    const going: Going = { ...before, next: thread.planning ? { _tag: 'AfterTurn' } : next }
    yield* store.save(id, { going })
    if (thread.planning) return false
    const waits = yield* go(thread, going, yield* Clock.currentTimeMillis, failed)
    if (!waits || thread.state._tag !== 'Idle') return waits
    // Switched off meanwhile, nothing would end its rest.
    return yield* Effect.suspend(() =>
      goingOf(id) === null ? Effect.succeed(false) : Effect.as(threads.unsettle(id, 'resting'), true),
    ).pipe(acting.withPermit)
  })

  /** A plan is for the user to answer, so nothing is due any more. */
  const stopWaiting = (id: ThreadId, going: Going) =>
    Effect.suspend(() =>
      goingOf(id) === going ? store.save(id, { going: { ...going, next: { _tag: 'AfterTurn' } } }) : Effect.void,
    ).pipe(acting.withPermit, Effect.as(false))

  const end = Effect.fnUntraced(function* (id: ThreadId) {
    yield* switchOff(id).pipe(acting.withPermit)
    // Its check still decides.
    if (!queuesForCheck((yield* threads.findThread(id)).state)) yield* threads.settle(id)
  })
  /** It may have been deleted since. */
  const endQuietly = (id: ThreadId) =>
    Effect.suspend(() => (goingOf(id) === null ? Effect.void : end(id))).pipe(
      Effect.catchCause((cause) => Effect.logWarning('a chat may still be kept going', cause)),
    )

  const isSteady = makeSteady()
  const lookAll = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const mayGo = isSteady(now)
    const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
    for (const thread of workspace.threads) {
      const { archived, id, planning, state } = thread
      const going = goingOf(id)
      if (!going || !mayGo || archived || isActive(state) || isChecking(id)) continue
      // Only the end of a turn says what is next, but the time can be over without one.
      if (going.next._tag === 'AfterTurn' && now < going.until) continue
      yield* (planning && now < going.until ? stopWaiting(id, going) : go(thread, going, now)).pipe(
        Effect.flatMap((waits) => (waits ? Effect.void : threads.settle(id))),
        Effect.catchCause((cause) => Effect.logWarning('a chat was not kept going', cause)),
      )
    }
  })
  // Often, because a timer for the exact moment would be late after the computer slept.
  yield* Effect.forkScoped(Effect.repeat(lookAll, Schedule.spaced('5 seconds')))

  // The same moment as that of a “Continue at …”.
  yield* threads.lifted.pipe(
    Stream.runForEach((id) =>
      Effect.gen(function* () {
        const going = goingOf(id)
        if (going?.next._tag !== 'At') return
        yield* store.save(id, { going: { ...going, next: { _tag: 'At', at: yield* Clock.currentTimeMillis } } })
      }).pipe(
        acting.withPermit,
        Effect.catchCause((cause) => Effect.logWarning('a chat waits for a limit that is over', cause)),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* threads.interrupted.pipe(Stream.runForEach(endQuietly), Effect.forkScoped({ startImmediately: true }))
  yield* threads.workspace.pipe(
    Stream.runForEach((workspace) =>
      Effect.forEach(
        workspace.threads.filter(({ archived }) => archived),
        ({ id }) => endQuietly(id),
        { discard: true },
      ),
    ),
    Effect.forkScoped,
  )
  // The Mac has to stay awake for what is next. On battery only for what its state says goes on soon.
  yield* Stream.zipLatestWith(store.changes, threads.workspace, (_, workspace) =>
    workspace.threads.some(({ id }) => (goingOf(id)?.next._tag ?? 'AfterTurn') !== 'AfterTurn'),
  ).pipe(
    Stream.changes,
    Stream.switchMap((waits) => (waits ? Stream.fromEffect(threads.awaited(Effect.never)) : Stream.empty)),
    Stream.runDrain,
    Effect.forkScoped,
  )

  return {
    /** Whether the end of a good turn isn't the end yet. */
    decides: ({ id, planning }: Pick<Thread, 'id' | 'planning'>) => goingOf(id) !== null && !planning,
    /** Whether the user has heard of the trouble that a chat is in. */
    triesAgain: ({ id }: Pick<Thread, 'id'>) => (goingOf(id)?.tries ?? 0) > 0,
    afterTurn: (id: ThreadId, failed = false) =>
      afterTurn(id, undefined, failed).pipe(
        Effect.catchCause((cause) => Effect.as(Effect.logWarning('a chat was not kept going', cause), false)),
      ),
    /** `until` is null when the user gave no time. Null ends it. */
    set: Effect.fnUntraced(function* (id: ThreadId, wanted: { readonly until: number | null } | null) {
      if (wanted === null) return yield* end(id)
      const now = yield* Clock.currentTimeMillis
      const { archived, state } = yield* threads.findThread(id)
      const before = goingOf(id)
      const time = wanted.until === null ? null : { until: wanted.until, isGiven: true }
      const going: Going = {
        ...(before ?? {
          since: now,
          until: now + NIGHT,
          isGiven: false,
          hasWaited: false,
          empty: 0,
          tries: 0,
          next: { _tag: 'AfterTurn' },
        }),
        ...time,
      }
      yield* store.save(id, { going }).pipe(acting.withPermit)
      if (before || archived || isActive(state) || isChecking(id)) return
      if (!(yield* afterTurn(id, firstNext(state, now)))) yield* threads.settle(id)
    }),
  }
})
export type KeepGoing = Effect.Success<ReturnType<typeof makeKeepGoing>>
