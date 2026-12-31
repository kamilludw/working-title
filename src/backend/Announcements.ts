import { Clock, Effect, FiberMap, Layer, Option, Stream } from 'effect'
import { bugSearchLine } from '../shared/bugSearch.ts'
import {
  type AccountId,
  askedAt,
  askedAtWork,
  askedBy,
  isActive,
  isChecking,
  mayGoOn,
  needsModel,
  SCRATCH,
  type Thread,
  type ThreadId,
  type Workspace,
} from '../shared/domain.ts'
import { withoutBlock } from '../shared/findings.ts'
import type { FollowUp } from '../shared/followUp.ts'
import { type Answer, type BusyChat, fullTitle, PAGE_GONE, type ToMain } from '../shared/host.ts'
import { isGoingOn, limitOf, resumesAt } from '../shared/limits.ts'
import { limitText, progressOf, runsText } from '../shared/obstacleText.ts'
import { askingIn, offerIn, questionsIn } from '../shared/openQuestions.ts'
import { checkIn, isLastWord, type Transcript } from '../shared/transcript.ts'
import { FollowUps } from './FollowUps.ts'
import { Preferences } from './Preferences.ts'
import { askedIn } from './questions.ts'
import { withoutCode } from './replies.ts'
import { Threads } from './Threads.ts'

const LONGEST = 180
/** Restarting the program that has the local model takes less, and is no news. */
const MODEL_IS_GONE = '30 seconds'
/** How often the app looks whether anything can still wake Claude. */
const LOOK = '30 seconds'
/** After this long it is told anyway, in milliseconds: what runs may never end. */
const PATIENCE = 2 * 3_600_000
/** What asks, the command, its folder and the reason. */
const MOST_LINES = 4

/** The end of a reply as plain text: that is where agents say how it went, or what they want to know. */
export const lastWords = (markdown: string) => {
  const { instead, text } = withoutBlock(markdown)
  return [lastParagraph(text), instead].filter((part) => part !== '').join(' ')
}
const lastParagraph = (markdown: string) => {
  const text = wholeParagraph(markdown)
  if (text.length <= LONGEST) return text
  const end = text.slice(-LONGEST)
  return `…${end.slice(end.indexOf(' ') + 1)}`
}
const wholeParagraph = (markdown: string) => {
  const paragraphs = markdown.split(/\n\s*\n/).filter((paragraph) => /[\p{L}\p{N}]/u.test(paragraph))
  return (paragraphs.at(-1) ?? '')
    .replace(/^\s*```.*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#+|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
/** Not the one in an address or in code. */
const hasQuestion = (markdown: string) => /[?？](?!\w)/.test(wholeParagraph(withoutCode(withoutBlock(markdown).text)))

export const checkFailed = (command: string) => `Check failed: ${command}`

const cut = (text: string) => (text.length <= LONGEST ? text : `${text.slice(0, LONGEST)}…`)

/**
 * What there is to tell about a thread: the first of these that holds. The same key means the same news. Null when there
 * is nothing.
 */
const newsIn = (thread: Thread) => {
  const { archived, state, unread } = thread
  if (archived) return null
  if (state._tag === 'AwaitingApproval') return `question ${state.approvalId}`
  if (askedAtWork(state) !== null) return `question ${askedAtWork(state)}`
  if (needsModel(thread)) return 'model'
  if (unread === null) return null
  return `finished ${unread}`
}

type Chats = Pick<Workspace, 'projects' | 'threads'>
const projectOf = ({ projects }: Pick<Chats, 'projects'>, { projectId }: Thread) =>
  projectId === SCRATCH ? null : (projects.find(({ id }) => id === projectId)?.name ?? null)

/** One that asks something and goes on meanwhile is too. */
export const isAtWork = (thread: Thread) =>
  (['Starting', 'Running'].includes(thread.state._tag) || mayGoOn(thread.state)) && !needsModel(thread)
/**
 * Whether it also gets on now. One that waits for the user or for its plan may do so for days, and so may one whose
 * local model is gone: only the user starts that again.
 */
export const works = (thread: Thread) =>
  isAtWork(thread) && !(thread.state._tag === 'Running' && thread.state.retry?._tag === 'Limit')

export const busyChats = ({ projects, threads }: Chats): ReadonlyArray<BusyChat> => {
  const chat = (thread: Thread, needsYou: boolean): BusyChat => ({
    threadId: thread.id,
    title: thread.title,
    project: projectOf({ projects }, thread),
    needsYou,
    hasTurn: isActive(thread.state) || mayGoOn(thread.state),
    works: works(thread),
  })
  const waiting = threads.flatMap((thread) => {
    const since = askedAt(thread.state)
    return since === null ? [] : [{ thread, since }]
  })
  return [
    ...waiting.sort((a, b) => a.since - b.since).map(({ thread }) => chat(thread, true)),
    ...threads.filter(needsModel).map((thread) => chat(thread, true)),
    ...threads
      .filter((thread) => isAtWork(thread) && askedAt(thread.state) === null)
      .map((thread) => chat(thread, false)),
  ]
}

/** What is due later than that doesn't keep the Mac awake until then. */
const AHEAD = 12 * 3_600_000
/** What is due goes a little later, as nothing looks all the time, and a follow-up lets others go first. */
const GRACE = 2 * 60_000

/**
 * When the next one goes on by itself, if that is before long: after a limit, when the agent wakes itself, or with a
 * follow-up, also one in the archive.
 */
export const goesOnAt = (threads: ReadonlyArray<Thread>, followUps: ReadonlyArray<FollowUp>, now: number) => {
  const continuing = threads.flatMap(({ archived, queue, state, timer }) => {
    if (archived) return []
    // Claude itself waits then.
    if (state._tag === 'Running' && state.retry?._tag === 'Limit') return [state.retry.resetsAt]
    // It can't wake Claude during a turn, which may wait for the user.
    return [resumesAt({ queue }), isActive(state) ? null : timer?.at].filter((at) => typeof at === 'number')
  })
  const near = [...continuing, ...followUps.map(({ at }) => at)].filter((at) => at - now <= AHEAD && now - at < GRACE)
  return near.length === 0 ? null : Math.min(...near)
}

/** The last thing in a transcript that is worth telling. */
const lastIn = (items: Transcript['items']) => {
  const check = checkIn(items)
  return items.findLast((item) => isLastWord(item, check))?.content
}
/** The limit that is all there is to tell. */
const limitIn = (thread: Thread, items: Transcript['items']) => {
  const last = lastIn(items)
  return last?._tag === 'Notice' && last.obstacle?._tag === 'Limit' ? limitOf(thread) : null
}

/**
 * Whether running into a known limit is news after the last message: the user wrote it, or it was to go on after that
 * limit or a sign-in. A follow-up the user set counts as theirs. An agent that woke by itself, at `wokenAt`, goes on without one.
 */
const isTry = (items: Transcript['items'], wokenAt: number | null) => {
  const last = items.findLast(({ content }) => content._tag === 'UserMessage')
  if (last?.content._tag !== 'UserMessage' || (wokenAt !== null && (last.at ?? 0) < wokenAt)) return false
  return last.content.by === undefined || isGoingOn(last.content)
}

/**
 * Whether the end of a turn is only a step, as what still runs may wake Claude again: it began this one itself, wants
 * nothing from the user, and the user had no part in it.
 */
const isStep = ({ background, provider, state }: Thread, items: Transcript['items'], wokenAt: number | null) => {
  if (provider !== 'claude' || state._tag !== 'Idle' || background.length === 0 || wokenAt === null) return false
  const last = lastIn(items)
  if (last?._tag !== 'AgentMessage' || last.replies || last.text.includes('?')) return false
  return !items.some(({ at, content }) => ['UserMessage', 'Answers'].includes(content._tag) && (at ?? 0) >= wokenAt)
}

/** Whether a chat goes no further without the user, or only has to tell something. */
const waits = (thread: Thread, items: Transcript['items']) => {
  const { state } = thread
  if (state._tag === 'AwaitingApproval' || state._tag === 'Failed') return true
  if (askedAtWork(state) !== null || needsModel(thread)) return true
  const last = lastIn(items)
  switch (last?._tag) {
    case 'AgentMessage':
      return last.asks !== undefined || last.replies !== undefined || hasQuestion(last.text)
    case 'Notice':
      return last.waits === true || last.newsOf !== undefined || last.obstacle !== undefined
    // Only told when it failed.
    case 'Check':
    case 'Proposal':
      return true
    default:
      return false
  }
}

export const notification = (
  thread: Thread,
  project: string | null,
  { approvals, items }: Pick<Transcript, 'approvals' | 'items'>,
  isLoud: boolean,
): Extract<ToMain, { _tag: 'Notify' }> => {
  const sound = isLoud ? (waits(thread, items) ? 'knock' : 'click') : null
  const about = { _tag: 'Notify', threadId: thread.id, title: fullTitle(project, thread.title), sound } as const
  const { state } = thread
  if (state._tag === 'AwaitingApproval') {
    const approval = approvals.find(({ id }) => id === state.approvalId)
    if (!approval) return { ...about, body: 'Needs an answer.', approvalId: null }
    const from = approval.by ? [askedBy(approval.by)] : []
    if (approval._tag === 'Questions') {
      const asked = [...from, ...approval.questions.map(({ text }) => text)]
      return { ...about, body: cut(asked.join('\n')), approvalId: null }
    }
    const { id, options, reason, title } = approval
    // Without blank lines, which would push the rest out of sight.
    const lines = [...from, title, askedIn(approval), reason]
      .filter(Boolean)
      .join('\n')
      .split(/\n(?:[ \t]*\n)*/)
    const question = lines.join('\n')
    // Nobody should allow what they can't see.
    if (question.length > LONGEST || lines.length > MOST_LINES)
      return { ...about, body: cut(question), approvalId: null }
    const isAnswerable = options.includes('accept') && options.includes('decline')
    return { ...about, body: question, approvalId: isAnswerable ? id : null }
  }
  if (askedAtWork(state) !== null) {
    const asked = questionsIn(askingIn(items, thread)).map(({ text }) => text)
    return { ...about, body: cut(asked.join('\n')), approvalId: null }
  }
  if (needsModel(thread)) return { ...about, body: progressOf(thread.provider, state), approvalId: null }
  const limit = limitIn(thread, items)
  if (limit) return { ...about, body: limitText(limit, false), approvalId: null }
  const last = lastIn(items)
  const said =
    last?._tag === 'AgentMessage' || last?._tag === 'Proposal'
      ? lastWords(last.text)
      : last?._tag === 'Notice'
        ? last.text
        : last?._tag === 'Check'
          ? cut(checkFailed(last.command))
          : last?._tag === 'BugSearch'
            ? cut(bugSearchLine(last, 'completed'))
            : ''
  // Not below questions, as their options aren't in it.
  if (said && state._tag === 'Idle' && last?._tag === 'AgentMessage' && !last.asks)
    return { ...about, body: said, approvalId: null, canReply: true }
  return { ...about, body: said || (state._tag === 'Failed' ? state.reason : 'Finished.'), approvalId: null }
}

/** The side of the main process that the backend talks to. */
export interface MainPort {
  readonly postMessage: (message: ToMain) => void
  readonly on: (event: 'message', listener: (event: { readonly data: unknown }) => void) => unknown
  readonly off: (event: 'message', listener: (event: { readonly data: unknown }) => void) => unknown
}

/** Tells the main process which chats are busy, and what the user should hear about. */
export const layer = (main: MainPort) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const threads = yield* Threads
      const preferences = yield* Preferences
      /** The news of each thread that has been dealt with. */
      const told = new Map<ThreadId, string>()
      /** The question that a thread goes on without, once told. It is there again after everything that comes in between. */
      const aside = new Map<ThreadId, string>()
      /** Since when a thread waits, or has waited, for an answer. */
      const waited = new Map<ThreadId, number>()
      /** By account, the limit that was announced last, and the chats that began a turn since. */
      const limits = new Map<AccountId, { readonly key: string; readonly tried: Set<ThreadId> }>()
      /** What is told unless it changes before. */
      const late = yield* FiberMap.make<ThreadId>()
      /** When the first step of a thread ended that the user wasn't told of since they last heard of it. */
      const held = new Map<ThreadId, number>()
      /** What the user had in front of them, so that they weren't told, and when. */
      const seen = new Map<ThreadId, { readonly news: string | undefined; readonly at: number }>()
      let busy = ''
      let all: Chats = { projects: [], threads: [] }
      let isUnderway = false
      let isBusy = false
      let expected: ReadonlyArray<FollowUp> = []

      const tellBusy = Effect.map(Clock.currentTimeMillis, (now) => {
        const chats = busyChats(all)
        const isDoing = chats.some(({ works }) => works)
        const next = goesOnAt(all.threads, expected, now)
        const message = {
          _tag: 'BusyChats',
          chats,
          working: isUnderway || isDoing || next !== null,
          onBattery: isBusy || isDoing,
          goesOnAt: next,
        } as const
        const text = JSON.stringify(message)
        if (text !== busy) main.postMessage(message)
        busy = text
      })

      /** Unless something keeps quiet about it. Whatever isn't sure to be known already is told. */
      const tell = Effect.fnUntraced(function* (thread: Thread, goesOn = false) {
        const { finished, needsYou, sound } = (yield* preferences.current).notifications
        const asSeen = Effect.map(Clock.currentTimeMillis, (at) => {
          seen.set(thread.id, { news: told.get(thread.id), at })
        })
        if (threads.isLookedAt(thread.id)) return yield* asSeen
        const isEnd = askedAtWork(thread.state) === null && !needsModel(thread)
        if (!isEnd) {
          if (!needsYou) return
          // Below others it may be out of sight.
          const isOnly = busyChats(all).filter(({ needsYou }) => needsYou).length === 1
          if (isOnly && threads.seesQuestions()) return yield* asSeen
        } else {
          // An earlier turn, once it goes on after a question. Whether it is finished is for the check to say.
          if (!(finished || needsYou) || isActive(thread.state) || isChecking(thread.state)) return
          if (threads.isSetUnread(thread)) return
        }
        // Deleted since, perhaps.
        const first = yield* Effect.option(Stream.runHead(threads.watch(thread.id)))
        const snapshot = Option.getOrUndefined(Option.flatten(first))
        if (snapshot?._tag !== 'Snapshot') return
        // An open question makes that end one too, also with a notice or a failed check below it.
        const isQuestion = isEnd && !finished
        const offer = isQuestion && askedAt(thread.state) !== null ? offerIn(snapshot.items, thread) : undefined
        if (isQuestion && !offer) return
        const limit = limitIn(thread, snapshot.items)
        const known = limits.get(thread.account)
        // Another chat has said so, unless somebody tried again in this one.
        if (limit && known?.key === limit.key) {
          const wokenAt = (yield* threads.peek(thread.id))?.wokenAt ?? null
          if (!known.tried.has(thread.id) || !isTry(snapshot.items, wokenAt)) return
        }
        const items = offer ? snapshot.items.slice(0, snapshot.items.indexOf(offer) + 1) : snapshot.items
        const message = notification(thread, projectOf(all, thread), { ...snapshot, items }, sound)
        const body =
          goesOn && thread.background.length > 0 ? `${message.body} · ${runsText(thread.background)}` : message.body
        main.postMessage({ ...message, body })
        held.delete(thread.id)
        if (limit) limits.set(thread.account, { key: limit.key, tried: new Set() })
      })

      const tellNow = (id: ThreadId, goesOn = false) =>
        Effect.suspend(() => {
          const now = all.threads.find((thread) => thread.id === id)
          return now ? tell(now, goesOn) : Effect.void
        })

      /** Not before Claude can't go on by itself, as two looks in a row have it: it takes a moment to wake. */
      const tellOnceDone = Effect.fnUntraced(function* (id: ThreadId, since: number) {
        for (let quiet = 0; quiet < 2; ) {
          if ((yield* Clock.currentTimeMillis) - since >= PATIENCE) return yield* tellNow(id, true)
          yield* Effect.sleep(LOOK)
          quiet = (yield* threads.isAwaiting(id)) ? 0 : quiet + 1
        }
        yield* tellNow(id)
      })

      const announce = Effect.fnUntraced(function* (thread: Thread) {
        const news = newsIn(thread)
        const before = told.get(thread.id) ?? null
        if (news === before) return
        if (thread.state._tag === 'AwaitingApproval') waited.set(thread.id, thread.state.since)
        // Its agent went on without the answer, and the user knows the question.
        else if (news !== null && askedAtWork(thread.state) === waited.get(thread.id)) {
          aside.set(thread.id, news)
          return void told.set(thread.id, news)
        }
        // Whether what is sent answers its question shows once it runs. What the app sends doesn't.
        if (thread.state._tag === 'Starting' && before !== null && before === aside.get(thread.id)) return
        yield* FiberMap.remove(late, thread.id)
        const known = thread.background.length > 0 ? yield* threads.peek(thread.id) : null
        if (news !== null && known && isStep(thread, known.items, known.wokenAt)) {
          // What was told before stays until there is more to tell, but not a question that is answered.
          if (before?.startsWith('question')) main.postMessage({ _tag: 'Withdraw', threadId: thread.id })
          told.set(thread.id, news)
          const since = held.get(thread.id) ?? (yield* Clock.currentTimeMillis)
          held.set(thread.id, since)
          return yield* FiberMap.run(late, thread.id, tellOnceDone(thread.id, since))
        }
        held.delete(thread.id)
        // It is no longer true, whether or not something replaces it.
        if (before !== null) main.postMessage({ _tag: 'Withdraw', threadId: thread.id })
        if (news === null) return void told.delete(thread.id)
        told.set(thread.id, news)
        if (thread.state._tag !== 'AwaitingApproval' && askedAtWork(thread.state) !== null) {
          if (aside.get(thread.id) === news) return
          aside.set(thread.id, news)
        }
        if (!needsModel(thread)) return yield* tell(thread)
        yield* FiberMap.run(late, thread.id, Effect.delay(tellNow(thread.id), MODEL_IS_GONE))
      })

      const onWorkspace = Effect.fnUntraced(function* (workspace: Workspace, index: number) {
        const { threads: chats } = workspace
        for (const { account, id, state } of chats) {
          const limit = limits.get(account)
          const before = all.threads.find((thread) => thread.id === id)
          if (!limit || !before || isActive(state) === isActive(before.state)) continue
          if (isActive(state)) limit.tried.add(id)
          // It ended without running into it, so that was over.
          else if (state._tag === 'Idle' && limit.tried.has(id)) limits.delete(account)
        }
        all = workspace
        yield* tellBusy
        // What was unread when the app was closed is no news, but that it crashed is.
        if (index === 0) {
          for (const thread of chats) {
            const news = newsIn(thread)
            if (news !== null && !threads.cutOff.includes(thread.id)) told.set(thread.id, news)
          }
        }
        const present = new Set(chats.map(({ id }) => id))
        for (const threadId of told.keys())
          if (!present.has(threadId)) {
            told.delete(threadId)
            held.delete(threadId)
            main.postMessage({ _tag: 'Withdraw', threadId })
          }
        yield* Effect.forEach(chats, announce, { discard: true })
      })

      yield* threads.workspace.pipe(Stream.mapEffect(onWorkspace), Stream.runDrain, Effect.forkScoped)
      // They had left the Mac by then.
      yield* threads.left.pipe(
        Stream.runForEach((leftAt) => {
          const missed = [...seen].filter(([id, { at, news }]) => at >= leftAt && told.get(id) === news)
          seen.clear()
          return Effect.forEach(missed, ([id]) => tellNow(id), { discard: true })
        }),
        Effect.forkScoped,
      )
      yield* threads.isUnderway.pipe(
        Stream.runForEach((is) =>
          Effect.suspend(() => {
            if (is === isUnderway) return Effect.void
            isUnderway = is
            return tellBusy
          }),
        ),
        Effect.forkScoped,
      )
      yield* threads.isBusy.pipe(
        Stream.runForEach((is) =>
          Effect.suspend(() => {
            isBusy = is
            return tellBusy
          }),
        ),
        Effect.forkScoped,
      )
      yield* (yield* FollowUps).all.pipe(
        Stream.runForEach((followUps) => {
          expected = followUps
          return tellBusy
        }),
        Effect.forkScoped,
      )
      // What is due comes near, and passes, without anything else happening.
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep('1 minute'), tellBusy)))

      const reply = (threadId: ThreadId, text: string) =>
        threads
          .queueMessage(threadId, { text, images: [] }, 'afterTurn')
          .pipe(
            Effect.catch(({ message }) =>
              threads.tell(threadId, `Your reply could not be sent. ${message}\n\n${text}`, { waits: true }),
            ),
          )

      const run = Effect.runForkWith(yield* Effect.context())
      const onMessage = ({ data }: { readonly data: unknown }) => {
        const answer = data as Answer | string
        if (answer === PAGE_GONE) return void run(Effect.ignore(threads.look([], false)))
        if (typeof answer === 'string') return
        if (answer._tag === 'Reply') return void run(Effect.ignore(reply(answer.threadId, answer.text)))
        if (answer._tag !== 'Answer') return
        // The question may have been answered in the window meanwhile.
        run(Effect.ignore(threads.respond(answer.threadId, answer.approvalId, answer.decision)))
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => main.on('message', onMessage)),
        () => Effect.sync(() => main.off('message', onMessage)),
      )
    }),
  )
