import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  Cache,
  Cause,
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schedule,
  Scope,
  Semaphore,
  Stream,
  Struct,
  SubscriptionRef,
} from 'effect'
import { reminderOf } from '../shared/asks.ts'
import { saysAlready, writtenOutside } from '../shared/did.ts'
import {
  type Account,
  AccountId,
  type Answer,
  type Approval,
  ApprovalId,
  accountLabel,
  type Catalog,
  type ContextPart,
  type Errand,
  type Failure,
  formerly,
  type Grant,
  type HostedProvider,
  type ImageId,
  type Item,
  type ItemContent,
  ItemId,
  type ItemStatus,
  isActive,
  isChecking,
  isRefusal,
  isRestoring,
  isRewritten,
  isWords,
  type Message,
  type MoveAnswer,
  type MoveLine,
  NEW_REVIEW,
  NEW_THREAD,
  type Obstacle,
  ownerOf,
  type PathChange,
  type Permission,
  type Place,
  type PlanUse,
  PROVIDER_NAMES,
  type Project,
  ProjectId,
  QueuedId,
  type QueuedMessage,
  queuesForCheck,
  type Refusal,
  SCRATCH,
  type Settings,
  type SideAnswer,
  type SignInStep,
  type Skill,
  type Thread,
  type ThreadEvent,
  ThreadId,
  type ThreadState,
  UNSET,
  type UsageLimit,
  type Workspace,
  type Worktree,
  withoutExtras,
} from '../shared/domain.ts'
import { endedAsText } from '../shared/failure.ts'
import { reported } from '../shared/findings.ts'
import { goesAlone, SET_BY_AGENT } from '../shared/followUp.ts'
import { legible } from '../shared/legible.ts'
import {
  belongsToUser,
  besideSignIn,
  continuesAt,
  endedAs,
  endedUnheard,
  firstToSend,
  GO_ON,
  idleOf,
  isAhead,
  isAskedToReview,
  isGoingOn,
  isLifted,
  isTimed,
  LATE,
  liftedIn,
  limitReached,
  obstacleIn,
  restingAs,
  SIGNED_IN,
  stateAtStart,
  unsentIn,
} from '../shared/limits.ts'
import { linesIn, openLineIn } from '../shared/oneByOne.ts'
import { askedLast, askingIn, seenIn } from '../shared/openQuestions.ts'
import { Rejected } from '../shared/rejected.ts'
import type { RestorePreview } from '../shared/rpc/undo.ts'
import { nameFrom } from '../shared/rpc.ts'
import { ended as endedSubagent } from '../shared/subagent.ts'
import * as Transcript from '../shared/transcript.ts'
import { ended } from '../shared/workflow.ts'
import { Accounts } from './Accounts.ts'
import { AppTools } from './appTools/access.ts'
import { within } from './awakeTime.ts'
import { foldersOf, isStillRule, missingRules } from './commandRules.ts'
import { sentBy } from './connectors.ts'
import {
  CLEAR,
  COMPACT,
  Drivers,
  isClearing,
  ProviderError,
  type ProviderEvent,
  type Session,
  type SessionConfig,
} from './Driver.ts'
import { Exec } from './Exec.ts'
import {
  copyCheckpoints,
  findRoot,
  forgetCheckpoints,
  previewRestore,
  refuseOthers,
  restoreCheckpoint,
  saveCheckpoint,
} from './git/checkpoints.ts'
import { deedsOf } from './git/deeds.ts'
import { isWhereItBegan, keepBefore, mergeFork } from './git/forks.ts'
import { keepLost, lostSince, mayThrowAway, seeUncommitted } from './git/thrownAway.ts'
import { findWritten, unseen } from './github/written.ts'
import { grantsThatCount } from './grants.ts'
import {
  BACK_IN_PROJECT,
  cutAt,
  FILES_AS_NOW,
  FILES_OF_THEN,
  hasMissed,
  lastKnown,
  missedBefore,
  overBefore,
  saidIn,
  takeUp,
  toTell,
  WORKS_IN,
} from './handOver.ts'
import { Images } from './Images.ts'
import { afterStartingOver, asFilesAtFirst, Memory, type Seen } from './Memory.ts'
import { answeredItem, lineFor, openItem, refusedItem } from './questions.ts'
import { quoted } from './quoted.ts'
import { holdBack, type Offer, takeReplies, withoutReplies } from './replies.ts'
import { type Moves, Store, type ThreadRow, whyFailed } from './Store.ts'
import { goOnShort, shortIn, takeWhole } from './shortened.ts'
import { titleFrom } from './title.ts'
import { findWork, mayBeElsewhere, type WorkPlace } from './workElsewhere.ts'
import { mayHideRepo } from './worktrees/head.ts'
import { moreCareful, type Whose, whoseCode } from './worktrees/heldBack.ts'
import { Ports } from './worktrees/Ports.ts'
import { baseOf, isStrange, listWorktrees, seemsStrange } from './worktrees/repo.ts'

const gone = new Rejected({ message: 'This chat no longer exists.' })
export const beingMade = new Rejected({ message: 'This chat’s worktree is still being made.' })
const setupStopped = new Rejected({ message: 'You stopped the setup of this chat’s worktree. Send it again to go on.' })
const beingRemoved = new Rejected({ message: 'This worktree is being removed.' })
const inSettings = new Rejected({ message: 'This account is being signed in or removed in Settings.' })
const builtIn = new Rejected({ message: 'Scratch is part of the app. Delete its chats instead.' })
const nothingUnsent = new Rejected({ message: 'There is nothing to send again.' })
const nothingToSend = new Rejected({ message: 'Write a message first.' })
/** So many images go with a message that hands over a conversation. Claude takes 32 MB at once, so 6 of the largest. */
const MOST_HANDED_OVER = 5
/** So many images of tools are kept for each chat. Agents that look at pages make many. */
const MOST_SEEN = 20
const imagesSeen = ({ content }: Item) => (content._tag === 'Tool' && content.images) || []
const isEmpty = ({ images, text }: Message) => text.trim() === '' && images.length === 0
const isFolder = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (it) => it.isDirectory(),
      () => false,
    ),
  )
/** The real path of a folder that the user chose. */
const folderAt = (input: string) =>
  Effect.tryPromise({
    try: async () => {
      const resolved = await realpath(input)
      if (!(await stat(resolved)).isDirectory()) throw new Error('not a folder')
      return resolved
    },
    catch: () => new Rejected({ message: `${input} is not a folder.` }),
  })
/** The path as it is now when only its capitals changed, or else as it was. */
const respelled = (path: string) =>
  Effect.promise(() =>
    realpath(path).then(
      (now) => (now.toLowerCase() === path.toLowerCase() ? now : path),
      () => path,
    ),
  )
/** Without links, as git and the app name folders. */
const realOf = (path: string) => Effect.promise(() => realpath(path).catch(() => path))
/**
 * For a thread that works in another folder from now on: its conversation stays behind. Whose that was still counts, as
 * a plan limit or being cut off is about the account.
 */
const ELSEWHERE = { providerThreadId: null, context: null, upTo: null, away: {}, short: null, wholes: [] }
/** For the window, while a check decides. A question stays open meanwhile. */
const unsettled = (checking: true | 'queue' | 'resting', thread: Pick<Live, 'handed' | 'row' | 'transcript'>) => {
  // It goes on without a reply.
  const asks = askedLast(thread.transcript.items, waitingOf(thread), false)
  return { ...idleOf({ ...thread.row, asks }), checking } as const
}
const waitingOf = ({ handed, row }: Pick<Live, 'handed' | 'row'>) => ({ queue: row.queue, handed: [...handed] })
/** For the window, and so that nothing else begins, while files are put back. */
const RESTORING = { _tag: 'Starting', restoring: true } as const
/** For the window, once an agent is gone. */
const NOTHING_LEFT = { background: [], timer: null }
/** How the chat begins to say what was lost when the agent was stopped as something could not be saved. */
const FAILED_TO_SAVE = 'An error stopped the agent, which ended'
/** After this long without a turn an agent is stopped. It takes some 250 MB, and seconds to come back. */
const IDLE = 30 * 60_000

/** For a message with which the user leaves. In tags, as the user didn't write it. */
const ASK_FIRST = `<before_you_start>
The user leaves for hours right after this message. Look around briefly (at most 6 reads), then, before you start, use AskUserQuestion once: at most three questions in one card, only choices that are the user's to make: where a sensible owner could go either way, where another choice later would mean doing much of the work again or would surprise them, and that the repo's docs don't answer. Not how you will write the code. Each question at most 15 words, two options of at most 6 words. If there is nothing like that, ask nothing and start.
</before_you_start>`
/** How long after the message such questions can come, and then wait for somebody to touch them. */
const ALONE = 5 * 60_000
/** How long any other question of Claude's waits in a chat that is kept going. */
const AWAY = 10 * 60_000

/** With the first message of a schedule. In a git project, as elsewhere there are no worktrees. */
const WORK_APART = `<scheduled>
This was started by a schedule. The project folder may have changes that are not committed and not yours. Leave them, the branch and the folder as they are: before you change a file, go into a worktree of your own with EnterWorktree, and work there.
</scheduled>`

/** With the first message of a schedule or a follow-up that Claude finishes alone: it told the user to change its settings. */
const NOBODY_THERE = `<nobody_there>
Nobody is at the computer now. Do whatever you can. A push, a merge, a release, a message to others, a change on another machine and a deletion outside the project wait, even if the message asks for them. The user only has to answer here, such as “push it”: no setting has to change. End with what waits, if anything does.
</nobody_there>`

const workedUntil = ({ row: { worked } }: Pick<Live, 'row'>, to: number) => worked && { ...worked, to }

const firstLine = (text: string) => text.trim().split('\n', 1)[0]?.slice(0, 60) ?? ''

const withoutWorktree = (what: 'stopped' | 'was quit') =>
  `The app ${what} before the worktree was ready. This chat works where it did unless you choose another folder.`

/** `what`: whether the chat leaves its project, only its folder there, or that for a new branch. */
type Leaver = (id: ThreadId, what: 'project' | 'folder' | 'branch') => Effect.Effect<void>
const NO_MOVES: Moves = { line: null, hasGone: false, never: [], since: null, left: [], isConversationLeft: false }
/** Only what the chat itself does from here on says where its work is. */
const fromHere = (moves: Moves | null, items: ReadonlyArray<Item>): Moves => ({
  ...NO_MOVES,
  ...moves,
  since: items.at(-1)?.id ?? null,
})

const notMoved = 'This chat could not go to its new worktree. It works where it did unless you choose another folder.'

/** Ends the id of the step with what a command changed, after that of the command. */
const CHANGES = '/changes'

/** What a thread would lose with its agent although its turn is over. Null for nothing. */
const leftIn = ({ background, provider, state, timer }: Thread, now: number) => {
  const names = background.map(({ name }) => firstLine(name)).join(', ')
  const running = names && `what was still running: ${names}`
  // Claude only tells what is set when a turn isn't stopped, so this may be one that is over.
  if (!isAhead(timer, now)) return running ? { what: running, isWaiting: false } : null
  const set = `the timer that ${PROVIDER_NAMES[provider]} had set`
  // Nobody can tell a server from what the agent waits for, but with a timer it had meant to go on.
  const isWaiting = state._tag !== 'Failed' && !isActive(state)
  return { what: running ? `${set}, and ${running}` : `${set}.`, isWaiting }
}
type Left = NonNullable<ReturnType<typeof leftIn>>
/** What a chat says of that. After a timer it is a failure, so that Go on is offered. */
const lostItem = (how: string, { isWaiting, what }: Left, cutOff: Obstacle = { _tag: 'CutOff' }): Item => ({
  id: ItemId.make(randomUUID()),
  status: isWaiting ? 'failed' : 'completed',
  content: { _tag: 'Notice', text: `${how} ${what}`, ...(isWaiting && { obstacle: cutOff }), news: true },
})

const asLegible = (approval: Approval): Approval => {
  const by = approval.by && { by: legible(approval.by) }
  if (approval._tag === 'Questions') {
    const questions = approval.questions.map((question) => ({
      ...question,
      options: question.options.map(({ preview, ...option }) =>
        preview === undefined ? option : { ...option, preview: legible(preview) },
      ),
    }))
    return { ...approval, ...by, questions }
  }
  const { changes, covers, detail, message, reason, says, title } = approval
  const text = message && legible(message.text)
  return {
    ...approval,
    ...by,
    title: legible(title),
    detail: legible(detail),
    reason: reason && legible(reason),
    ...(says && { says: legible(says) }),
    ...(covers !== undefined && { covers: legible(covers) }),
    ...(message &&
      text !== undefined && {
        message: {
          about: legible(message.about),
          text,
          // What is hidden in it would go along unseen.
          ...(message.canChange && text === message.text && { canChange: true }),
        },
      }),
    ...(changes && {
      changes: changes.map(({ diff, kind, path }) => ({ kind, path: legible(path), diff: legible(diff) })),
    }),
  }
}

const quitDuring = (approvals: ReadonlyArray<Approval>) => {
  if (approvals.length === 0) return 'The app was quit while the agent was working.'
  const asked = approvals.flatMap((it) =>
    it._tag === 'Questions' ? it.questions.map(({ text }) => text) : [lineFor(it)],
  )
  return ['The app was quit while this waited for your answer:', ...asked].join('\n')
}

/** The setting that has the threads with a turn, so that a crash doesn't go unnoticed. */
const WORKING = 'working'
/** One of those, with the first message since it was idle. Older builds had only the id. */
type Working = ThreadId | readonly [ThreadId, ItemId, 'quit'?]
/** The same for what `leftIn` tells of each. */
const LEFT = 'left'
/** The same for threads whose worktree is being made. */
const PREPARING = 'preparing'
/** The setting that says when the app last cut any off. */
const CUT_AT = 'cutAt'
/** The setting with what `setUnread` did. */
const SET_UNREAD = 'setUnread'
/** The setting with the threads that only the user can say go on, as `isHalted` tells. */
const HALTED = 'halted'
/** The setting with the threads that go on without the user, as `Alone` tells. */
const UNATTENDED = 'unattended'
/** The setting with the threads that were last archived by a deletion: the window ends it, also after a restart. */
const LEAVING = 'leaving'
/** The setting with the deleted threads whose checkpoints are still there, each with the folder of its project. */
const FORGOTTEN = 'forgotten'

/**
 * How far the message of a turn has come: to no agent yet, to one that is getting ready for it, or to one that has it,
 * as in a turn that the agent began itself. What starts a turn may only go on with it, or end it, while it is still the
 * thread's.
 */
interface Turn {
  at: 'starting' | 'connected' | 'sent'
  /** Done once the user stops it before the agent has the message, so that nobody waits for that agent. */
  readonly calledOff: Deferred.Deferred<void>
  /** Until when questions skip themselves, as the user leaves. Null when they wait, as those after the first do. */
  asksUntil: number | null
  /** Only when nobody is there from this message on: whether the agent is to leave the project's folder as it is. */
  readonly worksApart?: boolean
  /** The agent began it itself, without a message, so it has heard nothing new. */
  readonly woken?: true
}

/** Everything known about a thread that has been opened since launch. */
interface Live {
  row: ThreadRow
  /** Everything running for the thread. */
  scope: Scope.Closeable
  transcript: Transcript.Transcript
  /** Numbers events, so a subscriber can skip those its snapshot already contains. */
  seq: number
  readonly events: PubSub.PubSub<{ readonly seq: number; readonly event: ThreadEvent }>
  session: {
    readonly api: Session
    readonly scope: Scope.Closeable
    readonly grants: ReadonlyArray<Grant>
    readonly port: number | null
    readonly whose: Whose
    readonly memoryDir: string
    readonly projectId: ProjectId
    /** Whether the agent is in a turn. It may have begun that one itself, while a message was on its way. */
    inTurn: boolean
    /** Whether its last message had nobody there. The user can be back before that turn ends. */
    wasAlone: boolean
  } | null
  /** The agent that shortens a copy of its conversation. */
  shortening: Scope.Closeable | null
  /** Null once something ends it. */
  turn: Turn | null
  /** What the app itself asks the user for the agent. Null when the turn ends first. */
  readonly asking: Map<ApprovalId, Deferred.Deferred<Answer | null>>
  /** Stop pressed before the provider accepted the turn. */
  stopRequested: boolean
  /** The user stopped the turn, so what is queued waits. */
  stopped: boolean
  /** The turn began without the user while messages were queued, so those go on waiting for the user. */
  held: boolean
  /** While its files are put back: the state it has once they are. What it left running can wake the agent until then. */
  restoring: ThreadState | null
  /** When the agent began the turn by itself, in milliseconds. Null for one that a message began. */
  wokenAt: number | null
  /** Every message that was queued to go first. They keep their order, also when a turn ends before all have gone. */
  readonly urgent: Set<QueuedId>
  /** Those that can't wait for the end of this turn. */
  readonly steering: Set<QueuedId>
  /** Those of them that the turn may get as it goes. It is stopped for the others. */
  readonly handed: Set<QueuedId>
  /** When the newest message was sent, or the agent went on by itself. */
  startedAt: number
  /** When the last turn ended. */
  endedAt: number
  /** What was streamed since it was last saved. */
  readonly grown: Set<ItemId>
  /** What was streamed and isn't shown yet, as it may be the line that offers replies. */
  readonly heldBack: Map<ItemId, string>
  /** What the newest message of the agent offers. That counts once it is the end of a turn. */
  offered: { readonly by: ItemId; readonly offer: Offer } | null
  /** What undo lacks for the last message, as the user was told once. It may be so for every one. */
  undoLacks: string | null
  /** The message after which it has been working without a pause. Null while it is idle. */
  workingSince: ItemId | null
  /** The end of an agent took its timer since the last message was sent. */
  lostTimer: boolean
  /** The newest wait of the agent, which counts while its item runs. */
  rest: { readonly by: ItemId; readonly until: number } | null
}

/** Why a message goes that the user isn't sending now. `later`: the user wrote it, only earlier. */
type Unattended = Errand | 'later'

/** Nobody has to be there from this message on. `worksApart`: a change to files goes into a worktree. */
export interface Alone {
  readonly worksApart: boolean
}

type Decide = (thread: Pick<Thread, 'id' | 'projectId' | 'planning'>) => boolean

/** What a thread did since it was last idle. */
export interface Work {
  readonly threadId: ThreadId
  /** The first message of that. */
  readonly since: ItemId
}
/** A thread that has nothing more to do. */
export interface Finished extends Work {
  /**
   * `cut`: something cut it short, or only the user says that it goes on. The thread's state may not say that it failed,
   * as an open question goes first.
   */
  readonly ended: 'done' | 'cut' | 'failed'
}

/** What the window has to know of those. */
const ofMoves = (moves: Moves | null) => ({ moveLine: moves?.line ?? null, cameAfter: moves?.since ?? null })
/** A thread's row without what only the backend needs. The window gets all threads at every change of one. */
const forWindow = <Row extends Partial<ThreadRow>>({
  sharedSeen: _,
  providerThreadId: __,
  upTo: ___,
  copyOf: ____,
  asks: _____,
  isReview: ______,
  short: _______,
  moves,
  ...row
}: Row) => ({
  ...row,
  ...(moves !== undefined && ofMoves(moves)),
  ...(row.context && { context: { used: row.context.used, size: row.context.size } }),
  ...(row.away && {
    away: Object.fromEntries(Object.entries(row.away).map(([account, { upTo }]) => [account, { upTo }])),
  }),
  ...(row.wholes && { wholes: row.wholes.map(({ account, item }) => ({ account, item })) }),
})

/** How long a message may wait for the copy of the files. Only tests have more of it, as they run on a busy Mac. */
export const UndoPatience = Context.Reference<Duration.Input>('hearthside/backend/UndoPatience', {
  defaultValue: () => '10 seconds',
})

export class Threads extends Context.Service<
  Threads,
  {
    readonly workspace: Stream.Stream<Workspace>
    /** `own`: one that the app makes for itself. */
    readonly addProject: (path: string, own?: Pick<Project, 'id' | 'name'>) => Effect.Effect<Project, Rejected>
    /** Only in the app: the folder keeps its own name. */
    readonly renameProject: (id: ProjectId, name: string) => Effect.Effect<void, Rejected>
    /**
     * For a project whose folder is gone: where that is now. Moves no files but brings the memory along. Its threads
     * start new conversations with a hand-over, but for those in a worktree.
     */
    readonly moveProject: (id: ProjectId, path: string) => Effect.Effect<void, Rejected>
    /** Makes what Claude keeps outside the app the memory of this project. Not while a chat that shares it works. */
    readonly useClaudesMemory: (id: ProjectId, configDir: string | undefined) => Effect.Effect<void, Rejected>
    /** Agents have to ask again for these commands. */
    readonly disallow: (id: ProjectId, rule: string) => Effect.Effect<void, Rejected>
    /** Whether an agent may review the changes of another one there without a question. */
    readonly setReviewer: (id: ProjectId, provider: HostedProvider, on: boolean) => Effect.Effect<void, Rejected>
    /** With its threads. Never touches the files in the folder. */
    readonly deleteProject: (id: ProjectId) => Effect.Effect<void, Rejected>
    /** In the project's folder without a worktree. */
    /** `aside`: why it was made, when what a new thread starts with doesn't follow it. `like`: what this one follows, instead of the newest. */
    readonly createThread: (
      projectId: ProjectId,
      options?: {
        readonly worktree?: Worktree | null | undefined
        readonly aside?: 'review' | 'schedule' | undefined
        /** The chat whose agent has its changes reviewed in this one. */
        readonly reviewOf?: ThreadId | undefined
        readonly like?: ThreadId | undefined
      },
    ) => Effect.Effect<Thread, Rejected>
    /** What a new thread would ask this account's agent for. */
    readonly settingsFor: (projectId: ProjectId, account: AccountId) => Effect.Effect<Settings>
    /**
     * To a worktree, or to the project's folder when null. An agent's conversation belongs to a folder, so only a thread
     * without one can go, or one that has lost its folder: that one starts a new conversation with a hand-over.
     */
    readonly moveThread: (id: ThreadId, worktree: Worktree | null) => Effect.Effect<void, Rejected>
    /**
     * What the user says to a chat's `moveLine`. During a turn, `go` and `back` wait for its end. `go` adds the project
     * when the app doesn't have it, so ask first whether the user trusts that.
     */
    readonly answerMove: (id: ThreadId, answer: MoveAnswer) => Effect.Effect<void, Rejected>
    /** Runs before a chat goes to another project or folder, for what the user set for it in the old one. */
    readonly beforeLeaving: (tidy: Leaver) => Effect.Effect<void>
    /**
     * Moves a thread to a worktree that has yet to be made. Messages are queued until then. One with a conversation only
     * when it `goesOn` with that there, and what its agent left running ends. `make` calls `at` once there is a folder, which nobody can remove from then on. `stopped`: the user cut something
     * off, so messages go on waiting.
     */
    readonly prepareWorktree: (
      id: ThreadId,
      make: (
        at: (path: string) => Effect.Effect<void>,
      ) => Effect.Effect<
        { readonly worktree: Worktree; readonly notices: ReadonlyArray<string>; readonly stopped?: boolean },
        Rejected
      >,
      goesOn?: boolean,
    ) => Effect.Effect<void, Rejected>
    readonly isPreparing: (id: ThreadId) => Effect.Effect<boolean>
    /** Whether the app itself works on something for a thread that is idle: a worktree that is being made, or `underway`. */
    readonly isUnderway: Stream.Stream<boolean>
    /** The same without what only waits for a moment, or for GitHub. */
    readonly isBusy: Stream.Stream<boolean>
    readonly underway: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    /** The same for what only waits. */
    readonly awaited: <A, E, R>(wait: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    /** Stops the agents in a worktree and keeps them out during `remove`. Fails when one is working, or the worktree isn’t ready. */
    readonly vacate: (
      worktree: string,
      remove: Effect.Effect<void, Rejected>,
      branch?: string | null,
    ) => Effect.Effect<void, Rejected>
    /** Something else that needs a worktree, or any other folder. It is interrupted before the worktree goes. */
    readonly workIn: <A, E>(path: string, work: Effect.Effect<A, E>) => Effect.Effect<A, E | Rejected>
    readonly renameThread: (id: ThreadId, title: string) => Effect.Effect<void, Rejected>
    readonly deleteThread: (id: ThreadId) => Effect.Effect<void, Rejected>
    /** What going back to before a message would do to the files. */
    readonly previewRestore: (id: ThreadId, message: ItemId) => Effect.Effect<RestorePreview, Rejected>
    /** `shown`: the changes that the user saw. It is refused when there are others by now. */
    readonly restoreFiles: (
      id: ThreadId,
      message: ItemId,
      shown: RestorePreview['changes'],
    ) => Effect.Effect<void, Rejected>
    /**
     * A new thread with what came before a message, or with all and a line that says so when null. `isUnseen`: its agent
     * mustn't come across what the other one said after that.
     */
    readonly forkThread: (id: ThreadId, message: ItemId | null, isUnseen?: boolean) => Effect.Effect<Thread, Rejected>
    /**
     * Brings what a fork did since `upTo` to the thread that it came from: its changes to the files, uncommitted, and what
     * was said. All of it or nothing. `model` is its name, and `together` can save more with it.
     */
    readonly mergeFork: (
      fork: { readonly id: ThreadId; readonly upTo: ItemId; readonly model: string },
      into: ThreadId,
      together: (save: Effect.Effect<void>) => Effect.Effect<void>,
    ) => Effect.Effect<void, Rejected>
    /** A new thread that goes on with an agent's conversation from elsewhere. */
    readonly adoptThread: (
      projectId: ProjectId,
      account: Account,
      conversation: Pick<ThreadRow, 'providerThreadId' | 'title' | 'worktree'> & {
        readonly items: ReadonlyArray<Item>
      },
    ) => Effect.Effect<Thread, Rejected>
    readonly pin: (id: ThreadId, on: boolean) => Effect.Effect<void, Rejected>
    /** Also stops its agent. The next message brings it back. `leaving`: deleted, but the user can still undo that. */
    readonly archive: (id: ThreadId, on: boolean | 'leaving') => Effect.Effect<void, Rejected>
    /** Of one that is archived: whether that is only for as long as its deletion can be undone. */
    readonly isLeaving: (id: ThreadId) => Effect.Effect<boolean>
    /**
     * Tells which threads the user has in front of them, and whether that is because they went to another one.
     * `questions`: they see where every question appears. `leftAt`: nobody has been at the Mac since, so they missed what
     * ended after that.
     */
    readonly look: (
      ids: ReadonlyArray<ThreadId>,
      moved: boolean,
      questions?: boolean,
      leftAt?: number | null,
    ) => Effect.Effect<void, Rejected>
    /** Since when nobody has been at the Mac, each time that this is noticed. */
    readonly left: Stream.Stream<number>
    readonly isLookedAt: (id: ThreadId) => boolean
    readonly seesQuestions: () => boolean
    /**
     * Without a notification. By the user, to come back to it: one that is in front of them stays unread until they go
     * elsewhere. By the app it is read once they look at it.
     */
    readonly setUnread: (id: ThreadId, byUser?: boolean) => Effect.Effect<void, Rejected>
    /** Whether it is unread because of that, which is no news. */
    readonly isSetUnread: (thread: Pick<Thread, 'id' | 'unread'>) => boolean
    readonly configureThread: (id: ThreadId, account: AccountId, settings: Settings) => Effect.Effect<void, Rejected>
    readonly setPlanning: (id: ThreadId, planning: boolean) => Effect.Effect<void, Rejected>
    readonly setPermission: (id: ThreadId, permission: Permission) => Effect.Effect<void, Rejected>
    readonly findProject: (id: ProjectId) => Effect.Effect<Project, Rejected>
    /** The folder that a place stands for. */
    readonly folderOf: (place: Place) => Effect.Effect<string, Rejected>
    /** The first of some threads whose folder is in the same checkout as `folder`. */
    readonly findBeside: (folder: string, among: ReadonlyArray<Thread>) => Effect.Effect<Thread | null>
    /** At most as old as `maxAge`, in milliseconds, or else an hour. */
    readonly listModels: (projectId: ProjectId, account: AccountId, maxAge?: number) => Effect.Effect<Catalog, Rejected>
    readonly listSkills: (place: Place, account: AccountId) => Effect.Effect<ReadonlyArray<Skill>, Rejected>
    /** For every thread, from its next turn on. */
    readonly setGrant: (grant: Grant, on: boolean) => Effect.Effect<void>
    readonly watch: (id: ThreadId) => Stream.Stream<ThreadEvent, Rejected>
    /** What fills the context of its agent, null until the agent tells. */
    readonly contextParts: (id: ThreadId) => Stream.Stream<ReadonlyArray<ContextPart> | null, Rejected>
    readonly findThread: (id: ThreadId) => Effect.Effect<Thread, Rejected>
    /** Whether its agent has left something running, or a timer, that would end with it. */
    readonly isNeeded: (id: ThreadId) => Effect.Effect<boolean>
    /** Whether something that its agent left running is likely to wake it, as `isAwaiting` tells. */
    readonly isAwaiting: (id: ThreadId) => Effect.Effect<boolean>
    /** What a thread has now, if it has been opened since launch, and when its agent began the turn by itself. */
    readonly peek: (id: ThreadId) => Effect.Effect<(Transcript.Transcript & Pick<Live, 'wokenAt'>) | null>
    /** Every thread in which something happens, but for text that is streamed. */
    readonly touched: Stream.Stream<ThreadId>
    /** Not for one that was archived meanwhile, unless it is leaving. */
    readonly finished: Stream.Stream<Finished>
    /** Every thread that a plan's limit stops, unless the user had stopped it, or something before that. */
    readonly limited: Stream.Stream<ThreadId>
    /** Every thread whose limit turned out to be over before its time. */
    readonly lifted: Stream.Stream<ThreadId>
    /** Every thread that the user stops, before its turn has ended. */
    readonly interrupted: Stream.Stream<ThreadId>
    /** What the last quit or a crash cut off. */
    readonly unfinished: ReadonlyArray<Work>
    /** The threads that were working when the app crashed before this launch, or waited for what ended with it. */
    readonly cutOff: ReadonlyArray<ThreadId>
    /**
     * Whether only the user can say that it goes on: they stopped it, also before a restart, or a follow-up came after
     * a turn that got no further, and they have sent nothing since.
     */
    readonly isHalted: (id: ThreadId) => Effect.Effect<boolean>
    /** Goes up each time that `isHalted` becomes true, or would if it weren't. */
    readonly haltsOf: (id: ThreadId) => Effect.Effect<number>
    /** The user does something in the chat, so what comes next has somebody to ask. The turn that runs stays as it is. */
    readonly noteBack: (id: ThreadId) => Effect.Effect<void>
    /** Whether nobody is in the chat since a schedule or a follow-up began in it, so that its agent goes on without asking. */
    readonly isAlone: (id: ThreadId) => Effect.Effect<boolean, Rejected>
    /** The user says so without a message. */
    readonly letGoOn: (id: ThreadId) => Effect.Effect<void>
    /** Adds something that no agent did to a thread, or replaces it. */
    readonly putItem: (id: ThreadId, item: Item) => Effect.Effect<void, Rejected>
    /** Adds text to an item that isn't done yet. */
    readonly appendText: (id: ThreadId, item: ItemId, text: string) => Effect.Effect<void, Rejected>
    /** Asks whether the agent may do something that the app does for it. Null when its turn ended first, or nobody is there. */
    readonly askUser: (
      id: ThreadId,
      question: { readonly title: string; readonly detail: string; readonly reason: string | null },
      /** What a yes is called. Whoever asks remembers one for the project. */
      yes?: 'accept' | 'acceptInProject',
    ) => Effect.Effect<'accept' | 'decline' | Refusal | null, Rejected>
    /** For what the user should hear about in an idle thread, unless they look at it. */
    readonly markUnread: (id: ThreadId) => Effect.Effect<void, Rejected>
    /**
     * Which threads a check decides about: the end of a good turn of those is no news before `settle`. Whoever sets this
     * settles each thread that `finished` tells of. Saved is that it is unread, in case the app doesn't get that far.
     * `isKnown`: of these the user has heard that they fail for now. `isChecked`: what is queued in these waits for the
     * check, until `afterCheck`. `isKept`: Claude goes on in these though nobody answers.
     */
    readonly decideBy: (isDecided: Decide, isKnown: Decide, isChecked: Decide, isKept: Decide) => Effect.Effect<void>
    /**
     * Sends what is queued if `mayGo`: the check has passed, or there is none. Whether something goes; if it can't, the
     * chat says why. From here on nothing waits for that check.
     */
    readonly afterCheck: (id: ThreadId, mayGo: boolean) => Effect.Effect<boolean>
    /** For a check that goes on after a restart, or a chat that rests until the app sends it on. */
    readonly unsettle: (id: ThreadId, how: true | 'resting') => Effect.Effect<void, Rejected>
    /** Now it is news, unless the thread goes on. `stopped`: by the user, who knows if they had it in front of them. */
    readonly settle: (id: ThreadId, stopped?: boolean) => Effect.Effect<void>
    /** Says something in an idle thread that the user should hear about wherever they are. */
    readonly tell: (
      id: ThreadId,
      text: string,
      about?: Pick<Extract<Item['content'], { readonly _tag: 'Notice' }>, 'chat' | 'newsOf' | 'over'> & {
        readonly waits?: true
      },
    ) => Effect.Effect<void, Rejected>
    /**
     * Only while the thread is idle. `by` when it isn't the user who sends it. A turn that ended after `since` is one
     * piece of work with this one.
     */
    readonly sendTurn: (
      id: ThreadId,
      text: string,
      images?: ReadonlyArray<ImageId>,
      by?: Unattended,
      upTo?: Message['upTo'],
      since?: number,
      alone?: Alone,
    ) => Effect.Effect<void, Rejected>
    /** Sends what a failure kept from the agent, for the user, and returns it. */
    readonly sendAgain: (id: ThreadId) => Effect.Effect<Message, Rejected>
    /** Tells the agent, for the user, how the commands ended that it left running. */
    readonly tellEnded: (id: ThreadId) => Effect.Effect<void, Rejected>
    /**
     * Sends a message when the turn ends, or with `now` stops the turn for it if that can't take it. `join` gives it to
     * the turn, but never stops that. At once when there is none.
     */
    readonly queueMessage: (
      id: ThreadId,
      message: Message,
      when: 'afterTurn' | 'join' | 'now',
    ) => Effect.Effect<void, Rejected>
    /**
     * Sends each line of the list in a message as one of its own, when the turn before it has ended well. All are saved
     * before the first goes, so that a quit loses none.
     */
    readonly sendLines: (id: ThreadId, message: Message) => Effect.Effect<void, Rejected>
    /**
     * Tells the agent how a command of the user's ended, like a message of theirs. It only waits in the queue when they
     * put the chat away, a limit is to be over first, or they stopped it since: `haltsBefore` is what `haltsOf`
     * said when the command started.
     */
    readonly tellRan: (id: ThreadId, message: Message, haltsBefore: number) => Effect.Effect<void, Rejected>
    readonly unqueueMessage: (id: ThreadId, message: QueuedId) => Effect.Effect<void, Rejected>
    /** Has the agent make a copy of its conversation shorter, for later. The conversation stays as it is. */
    readonly shorten: (id: ThreadId) => Effect.Effect<void, Rejected>
    /** Takes the conversation back that a chat had until it went on from a summary, as the item says. */
    readonly takeWhole: (id: ThreadId, line: ItemId) => Effect.Effect<void, Rejected>
    /**
     * Sends the first queued message. The others follow. `by` when it isn't the user who sends it. `isPast`: not the
     * line that waits for a sign-in.
     */
    readonly sendQueued: (id: ThreadId, by?: QueuedMessage['by'], isPast?: boolean) => Effect.Effect<void, Rejected>
    /** Ends something the agent has running in the background. */
    readonly stopTask: (id: ThreadId, task: string) => Effect.Effect<void, Rejected>
    /** Asks its agent something beside the conversation. Starts none: that would read the whole chat again. */
    readonly askSide: (
      id: ThreadId,
      question: string,
      earlier: ReadonlyArray<SideAnswer>,
    ) => Effect.Effect<string, Rejected>
    /** Asks Claude what it does now instead of this step. Leaves nothing of it in the chat or its conversation. */
    readonly askAgain: (id: ThreadId, step: ItemId) => Effect.Effect<ReadonlyArray<ItemContent>, Rejected>
    /**
     * Queues a message for when the limit that stopped the thread is over. Only the first turn until then counts. `by`
     * when it isn't the user who asks for it.
     */
    readonly continueAfterLimit: (id: ThreadId, by?: 'limit') => Effect.Effect<void, Rejected>
    /** Queues a message for when an AWS profile works again, if the chat is still alone and waits for nothing else. */
    readonly continueAfterSignIn: (id: ThreadId, profile: string) => Effect.Effect<void, Rejected>
    readonly interrupt: (id: ThreadId) => Effect.Effect<void, Rejected>
    /** The user has nothing to say to the question at the end of a turn. */
    readonly leaveUnanswered: (id: ThreadId) => Effect.Effect<void, Rejected>
    readonly respond: (id: ThreadId, approval: ApprovalId, answer: Answer) => Effect.Effect<void, Rejected>
    /** Keeps questions that would skip themselves, as the user is there. */
    readonly stay: (id: ThreadId, approval: ApprovalId) => Effect.Effect<void, Rejected>
    /** The user no longer leaves, so what they have sent already hurries no question either. */
    readonly cancelLeave: (id: ThreadId) => Effect.Effect<void, Rejected>
    /** How many agents have a process now. */
    readonly agents: Effect.Effect<number>
    readonly usage: (account: AccountId) => Effect.Effect<ReadonlyArray<UsageLimit>, Rejected>
    /** Both only while no thread is working on the account. */
    readonly signIn: (id: AccountId) => Stream.Stream<SignInStep, Rejected>
    readonly removeAccount: (id: AccountId) => Effect.Effect<void, Rejected>
  }
>()('hearthside/backend/Threads') {
  static readonly layer = Layer.effect(
    Threads,
    Effect.gen(function* () {
      const store = yield* Store
      const drivers = yield* Drivers
      const accounts = yield* Accounts
      const memory = yield* Memory
      const exec = yield* Exec
      const undoPatience = yield* UndoPatience
      const images = yield* Images
      const ports = yield* Ports
      const tools = yield* AppTools
      const scope = yield* Effect.scope
      const opening = yield* Semaphore.make(1)
      /** So that nothing is added to a project, or its folder again, while it is being deleted. */
      const projects = yield* Semaphore.make(1)
      const sweeping = yield* Semaphore.make(1)
      const respelling = yield* Semaphore.make(1)
      /** Held while the memory of a project becomes another folder. */
      const switching = yield* Semaphore.make(1)
      const live = new Map<ThreadId, Live>()
      const touched = yield* PubSub.unbounded<ThreadId>()
      const finished = yield* PubSub.unbounded<Finished>()
      const limited = yield* PubSub.unbounded<ThreadId>()
      const lifted = yield* PubSub.unbounded<ThreadId>()
      const refilled = yield* PubSub.unbounded<ThreadId>()
      const interrupted = yield* PubSub.unbounded<ThreadId>()
      const userLeft = yield* PubSub.unbounded<number>()
      let isDecided: Decide = () => false
      let isKnown: Decide = () => false
      let isChecked: Decide = () => false
      let isKept: Decide = () => false
      let lookedAt: ReadonlyArray<ThreadId> = []
      let seesQuestions = false
      /** When something last ended in front of the user. */
      const seen = new Map<ThreadId, number>()
      /** What `setUnread` gave threads as `unread` for the user, since they last went to another one. */
      const setByUser = new Map<ThreadId, number>()
      /** The same for the app. After a restart nothing unread is news. */
      const setByApp = new Map<ThreadId, number>()
      const saveSetByUser = Effect.suspend(() =>
        Effect.ignoreCause(store.saveSetting(SET_UNREAD, JSON.stringify([...setByUser])), { log: 'Error' }),
      )
      const isSetUnread = ({ id, unread }: Pick<Thread, 'id' | 'unread'>) =>
        unread !== null && (setByUser.get(id) === unread || setByApp.get(id) === unread)
      /** Threads whose worktree is still being made. `path` is null until there is a folder. */
      const preparing = new Map<
        ThreadId,
        { readonly ready: Deferred.Deferred<void, Rejected>; readonly path: string | null }
      >()
      const worksOn = yield* SubscriptionRef.make({ all: 0, busy: 0 })
      const count = (byAll: number, byBusy: number) =>
        SubscriptionRef.update(worksOn, ({ all, busy }) => ({ all: all + byAll, busy: busy + byBusy }))
      const underway = <A, E, R>(work: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          count(1, 1),
          () => work,
          () => count(-1, -1),
        )
      const awaited = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          count(1, 0),
          () => wait,
          () => count(-1, 0),
        )
      /** Worktrees that are being removed. */
      const leaving = new Set<string>()
      /** What `workIn` runs, and where. */
      const guests = new Map<Fiber.Fiber<unknown, unknown>, string>()
      /** Accounts that are being signed in or removed, and what tells when that is over. */
      const held = new Map<AccountId, Deferred.Deferred<void>>()
      /** Every session until its agent has stopped, also of threads that are gone. */
      const sessions = new Set<{
        readonly thread: ThreadId
        readonly account: AccountId
        readonly stopped: Deferred.Deferred<void>
      }>()

      /** Later than the last, as each piece of news is told once, by its moment. */
      const newsAt = ({ unread }: ThreadRow) => Math.max(Date.now(), (unread ?? 0) + 1)
      const saveUnread = Effect.fnUntraced(function* (row: ThreadRow) {
        const saved = { ...row, unread: newsAt(row) }
        yield* store.saveThread(saved)
        return saved
      })
      const saveCutOff = Effect.fnUntraced(function* (row: ThreadRow, text: string, obstacle?: Obstacle) {
        const content = { _tag: 'Notice', text, ...(obstacle && { obstacle }), news: true } as const
        yield* store.saveItems(row.id, [{ id: ItemId.make(randomUUID()), status: 'failed', content }])
        return yield* saveUnread(row)
      })
      const saveLost = Effect.fnUntraced(function* (row: ThreadRow, how: string, left: Left, cutOff: Obstacle) {
        yield* store.saveItems(row.id, [lostItem(how, left, cutOff)])
        return yield* saveUnread(row)
      })
      /** With the worktree each has until then. */
      const savePreparing = Effect.suspend(() => {
        const waiting = [...preparing.keys()].map((id) => [id, live.get(id)?.row.worktree?.path ?? null])
        return Effect.ignoreCause(store.saveSetting(PREPARING, JSON.stringify(waiting)), { log: 'Error' })
      })
      const saveWorking = (all: ReadonlyArray<Working>) => store.saveSetting(WORKING, JSON.stringify(all))
      const workingNow = () =>
        [...live.values()].flatMap(({ row, workingSince }) =>
          workingSince === null ? [] : [[row.id, workingSince] as const],
        )
      const noteWorking = Effect.suspend(() => saveWorking(workingNow()))

      // In parallel, or a quit with many sessions would run out of time before it has stopped them all.
      const threadScopes = yield* Scope.fork(scope, 'parallel')

      // Streamed text is only saved with its finished item, so keep what a quit would cut off. The last one added runs
      // first: the agents may take longer to stop than the app has.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          const cutOff = { _tag: 'CutOff', at } as const
          let isAnyCutOff = false
          for (const thread of live.values()) {
            // From here on nobody listens to it.
            thread.session = null
            const { row, transcript, workingSince } = thread
            yield* store.saveItems(
              row.id,
              transcript.items.filter((item) => item.status === 'running'),
            )
            const chat = SubscriptionRef.getUnsafe(workspace).threads.find(({ id }) => id === row.id)
            const lost = chat && leftIn(chat, Date.now())
            if (workingSince !== null && isAskedToReview(transcript.items) && !belongsToUser(row, transcript.items)) {
              // The chat that waited for it says what was cut off.
              thread.workingSince = null
              yield* store.saveThread({ ...row, archived: true })
              yield* patchThread(row.id, { archived: true, state: { _tag: 'Idle' } })
            } else if (workingSince !== null) {
              isAnyCutOff = true
              yield* saveCutOff(row, quitDuring(transcript.approvals), cutOff)
            } else if (lost) {
              isAnyCutOff ||= lost.isWaiting
              yield* saveLost(row, 'Quitting ended', lost, cutOff)
            }
            // Or it would say so again once its agent has stopped.
            yield* patchThread(row.id, NOTHING_LEFT)
          }
          if (isAnyCutOff) yield* store.saveSetting(CUT_AT, JSON.stringify(at))
          yield* store.saveSetting(LEFT, '[]')
          yield* saveWorking(workingNow().map(([id, since]) => [id, since, 'quit']))
        }),
      )

      const settings = yield* store.settings
      const settingOf = (name: string, instead = '[]') =>
        JSON.parse(settings.find(({ key }) => key === name)?.value ?? instead)
      const marked: ReadonlyArray<readonly [ThreadId, number]> = settingOf(SET_UNREAD)
      for (const [id, unread] of marked) setByUser.set(id, unread)
      /**
       * The last turn of these was stopped or failed, or a message that went by itself came after such a one. The user has
       * sent nothing since, so nobody else goes on with it.
       */
      const halted = new Set<ThreadId>(settingOf(HALTED))
      /** Those that were last archived by a deletion. */
      const undoable = new Set<ThreadId>(settingOf(LEAVING))
      let forgotten: ReadonlyArray<readonly [ThreadId, string]> = settingOf(FORGOTTEN)
      const saveForgotten = Effect.suspend(() =>
        Effect.ignoreCause(store.saveSetting(FORGOTTEN, JSON.stringify([...forgotten])), { log: 'Error' }),
      )
      const setIn = (all: Set<ThreadId>, name: string) => (id: ThreadId, is: boolean) =>
        Effect.suspend(() => {
          if (all.has(id) === is) return Effect.void
          if (is) all.add(id)
          else all.delete(id)
          return Effect.ignoreCause(store.saveSetting(name, JSON.stringify([...all])), { log: 'Error' })
        })
      const saveHalted = setIn(halted, HALTED)
      /** Began with a schedule or a follow-up, and the user has sent nothing since. */
      const alone = new Set<ThreadId>(settingOf(UNATTENDED))
      const setAlone = setIn(alone, UNATTENDED)
      /** Whether its agent goes on without asking, and leaves what reaches others to the user. */
      const isAlone = ({ row }: Live) => alone.has(row.id) && goesAlone(row)
      /** How often each was halted since the app started, also when it was already. */
      const halts = new Map<ThreadId, number>()
      const haltsOf = (id: ThreadId) => halts.get(id) ?? 0
      const setHalted = (id: ThreadId, is: boolean) =>
        Effect.suspend(() => {
          if (is) halts.set(id, haltsOf(id) + 1)
          return saveHalted(id, is)
        })
      const setUndoable = setIn(undoable, LEAVING)
      const working: ReadonlyArray<Working> = settingOf(WORKING)
      const lost = working.flatMap((it) => (typeof it === 'string' ? [it] : it[2] === 'quit' ? [] : [it[0]]))
      // Read once: with a big memory that takes most of the start. So each is saved here too, or the next one undoes it.
      const rows = new Map((yield* store.threads).map((row) => [row.id, row]))
      const crashed: Array<ThreadRow> = []
      const startedAt = yield* Clock.currentTimeMillis
      const cutOff = { _tag: 'CutOff', at: startedAt } as const
      let isAnyCutOff = false
      for (const row of [...rows.values()].filter(({ id }) => lost.includes(id))) {
        const items = row.reviewOf === null ? [] : yield* store.items(row.id)
        if (isAskedToReview(items) && !belongsToUser(row, items)) {
          rows.set(row.id, { ...row, archived: true })
          yield* store.saveThread({ ...row, archived: true })
          continue
        }
        rows.set(row.id, yield* saveCutOff(row, 'The app stopped while the agent was working.', cutOff))
        isAnyCutOff = true
        crashed.push(row)
      }
      if (working.length > 0) yield* saveWorking([])
      const left = new Map<ThreadId, Left>(settingOf(LEFT))
      for (const row of rows.values()) {
        const ended = left.get(row.id)
        if (!ended || working.some((it) => it === row.id || it[0] === row.id)) continue
        rows.set(row.id, yield* saveLost(row, 'The app stopped, which ended', ended, cutOff))
        isAnyCutOff ||= ended.isWaiting
        crashed.push(row)
      }
      if (isAnyCutOff) yield* store.saveSetting(CUT_AT, JSON.stringify(startedAt))
      const lastCut: number | null = isAnyCutOff ? startedAt : settingOf(CUT_AT, 'null')
      const waiting: ReadonlyArray<readonly [string, string | null]> = settingOf(PREPARING)
      for (const row of rows.values())
        if (waiting.some(([id, path]) => id === row.id && path === (row.worktree?.path ?? null)))
          rows.set(row.id, yield* saveCutOff(row, withoutWorktree('stopped')))
      if (waiting.length > 0) yield* savePreparing

      const stopped = yield* store.stopped
      const workspace = yield* SubscriptionRef.make<Omit<Workspace, 'accounts'>>({
        grants: yield* store.grants,
        // Not saved: a later version may allow more again.
        projects: (yield* store.projects).map((project) => ({
          ...project,
          allowed: project.allowed.filter((rule) => isStillRule(rule, project.path)),
        })),
        threads: [...rows.values()].map((row) => {
          // Of all that can go wrong only this has yet to go on, perhaps the next day.
          const state = stateAtStart(row, (stopped.get(row.id) ?? []).map(failIfUnsent), lastCut)
          return {
            ...forWindow(row),
            ...ofMoves(row.moves),
            state,
            ...NOTHING_LEFT,
            handed: [],
            guess: null,
          }
        }),
      })

      // Forked after the finalizer above was added, so it ends before that says what is lost.
      yield* SubscriptionRef.changes(workspace).pipe(
        Stream.map(({ threads }) => {
          const all = threads.map((thread) => [thread.id, leftIn(thread, Date.now())] as const)
          return JSON.stringify(all.filter(([, left]) => left !== null))
        }),
        Stream.changes,
        Stream.runForEach((left) => Effect.ignoreCause(store.saveSetting(LEFT, left), { log: 'Error' })),
        Effect.forkIn(scope),
      )

      const models = yield* Cache.makeWith(
        Effect.fnUntraced(function* ({ account: id, cwd }: { readonly account: AccountId; readonly cwd: string }) {
          const account = yield* accounts.find(id)
          const catalog = yield* drivers[account.provider].models(cwd, yield* accounts.home(account))
          return { at: yield* Clock.currentTimeMillis, catalog }
        }),
        {
          capacity: 100,
          // Not failures or none: the user may fix those, say by signing in or getting a local model.
          timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value.catalog.models.length > 0 ? '1 hour' : 0),
        },
      )

      const findProject = (id: ProjectId) =>
        Effect.suspend(() => {
          const project = SubscriptionRef.getUnsafe(workspace).projects.find((p) => p.id === id)
          return project ? Effect.succeed(project) : new Rejected({ message: 'This project no longer exists.' })
        })

      const findThread = (id: ThreadId) =>
        Effect.suspend(() => {
          const thread = SubscriptionRef.getUnsafe(workspace).threads.find((t) => t.id === id)
          return thread ? Effect.succeed(thread) : gone
        })

      /** A Mac finds a folder whatever its capitals, but the memory goes by its real name. */
      const respell = Effect.fnUntraced(
        function* (id: ProjectId) {
          const { path: from } = yield* findProject(id)
          const path = yield* respelled(from)
          if (path === from) return
          yield* memory.move(from, path)
          // Added twice, before the app knew that it is the same folder. This one goes on under its old name.
          if (SubscriptionRef.getUnsafe(workspace).projects.some((project) => project.path === path)) return
          yield* store.respellProject(id, path)
          yield* SubscriptionRef.update(workspace, (w) => ({
            ...w,
            projects: w.projects.map((project) => (project.id === id ? { ...project, path } : project)),
          }))
        },
        respelling.withPermit,
        Effect.uninterruptible,
      )
      /** The project with this folder, also when only its capitals changed since. */
      const projectAt = Effect.fnUntraced(function* (path: string) {
        for (const project of SubscriptionRef.getUnsafe(workspace).projects)
          if (project.path.toLowerCase() === path.toLowerCase() && (yield* respelled(project.path)) === path)
            return project
        return null
      })
      const projectFolder = Effect.fnUntraced(function* (id: ProjectId) {
        const { path } = yield* findProject(id)
        if (yield* isFolder(path)) return path
        return yield* new Rejected({
          message: `This project’s folder is gone: ${path}. Connect its disk, or choose where it is now.`,
        })
      })
      const folderOf = Effect.fnUntraced(function* ({ projectId, threadId }: Place) {
        const { path } = yield* findProject(projectId)
        // Its worktrees too have the memory of the repo.
        if ((yield* respelled(path)) !== path) yield* respell(projectId)
        if (threadId === null) return yield* projectFolder(projectId)
        const thread = yield* findThread(threadId)
        if (thread.projectId !== projectId) return yield* gone
        if (!thread.worktree) return yield* projectFolder(projectId)
        if (yield* isFolder(thread.worktree.path)) return thread.worktree.path
        return yield* new Rejected({ message: `This chat’s folder is gone: ${thread.worktree.path}` })
      })
      const topOf = (folder: string) =>
        findRoot(folder).pipe(
          Effect.provideService(Exec, exec),
          Effect.orElseSucceed(() => null),
          Effect.map((root) => root ?? folder),
        )
      /** What undo doesn't reach. What a command threw away is put back by itself, so that says nothing of the rest. */
      const elsewhereSince = Effect.fnUntraced(function* (items: ReadonlyArray<Item>, message: ItemId, cwd: string) {
        const content = items.find(({ id }) => id === message)?.content
        if (content?._tag === 'ThrownAway' || (content?._tag === 'FilesRestored' && content.thrownAway)) return []
        return writtenOutside(Transcript.itemsAfter(items, message), yield* topOf(cwd))
      })
      const findBeside = Effect.fnUntraced(function* (folder: string, among: ReadonlyArray<Thread>) {
        const top = yield* topOf(folder)
        for (const other of among) {
          const theirs = yield* Effect.option(folderOf({ projectId: other.projectId, threadId: other.id }))
          if (Option.isSome(theirs) && (yield* topOf(theirs.value)) === top) return other
        }
        return null
      })

      const patchThread = (id: ThreadId, patch: Partial<Omit<Thread, 'id'>>) =>
        SubscriptionRef.update(workspace, (w) => ({
          ...w,
          threads: w.threads.map((thread) => (thread.id === id ? { ...thread, ...patch } : thread)),
        }))
      const setState = (id: ThreadId, state: ThreadState) => patchThread(id, { state })
      const tellHanded = ({ handed, row }: Live) => Effect.suspend(() => patchThread(row.id, { handed: [...handed] }))
      /** Moves an idle thread to `Starting`; false when it is already busy. */
      const claim = (id: ThreadId, state: ThreadState = { _tag: 'Starting' }) =>
        SubscriptionRef.modify(workspace, (w) => {
          const free = w.threads.some((thread) => thread.id === id && !isActive(thread.state))
          const threads = w.threads.map((t) => (free && t.id === id ? { ...t, state } : t))
          return [free, { ...w, threads }]
        })
      const stateOf = (id: ThreadId): ThreadState =>
        SubscriptionRef.getUnsafe(workspace).threads.find((t) => t.id === id)?.state ?? { _tag: 'Idle' }

      const open = Effect.fnUntraced(function* (id: ThreadId) {
        const existing = live.get(id)
        if (existing) return existing
        yield* findThread(id)
        const row = yield* store.thread(id)
        if (!row) return yield* gone
        // Anything still running was cut off when the app last closed.
        const items = (yield* store.items(id)).map(failIfUnsent).map(interruptIfRunning)
        const thread: Live = {
          row,
          scope: yield* Scope.fork(threadScopes, 'parallel'),
          transcript: { ...Transcript.empty, items },
          seq: 0,
          events: yield* PubSub.unbounded<{ readonly seq: number; readonly event: ThreadEvent }>(),
          session: null,
          shortening: null,
          turn: null,
          asking: new Map(),
          stopRequested: false,
          stopped: false,
          held: false,
          restoring: null,
          wokenAt: null,
          urgent: new Set(),
          steering: new Set(),
          handed: new Set(),
          startedAt: 0,
          endedAt: 0,
          grown: new Set(),
          heldBack: new Map(),
          offered: null,
          undoLacks: null,
          workingSince: null,
          lostTimer: false,
          rest: null,
        }
        live.set(id, thread)
        return thread
      }, opening.withPermit)

      const emit = (thread: Live, event: ThreadEvent) =>
        Effect.suspend(() => {
          thread.transcript = Transcript.apply(thread.transcript, event)
          thread.seq++
          const published = PubSub.publish(thread.events, { seq: thread.seq, event })
          return event._tag === 'ItemDelta' || event._tag === 'TaskPrinted'
            ? published
            : Effect.andThen(published, PubSub.publish(touched, thread.row.id))
        })

      const putItem = Effect.fnUntraced(function* (thread: Live, item: Item) {
        const known = thread.transcript.items.findLast(({ id }) => id === item.id)
        const at = known ? known.at : (item.at ?? (yield* Clock.currentTimeMillis))
        yield* emit(thread, { _tag: 'ItemUpserted', item: { ...item, ...(at !== undefined && { at }) } })
        // The transcript merges, so save its version rather than the argument.
        const merged = thread.transcript.items.findLast((i) => i.id === item.id)
        if (merged) yield* store.saveItems(thread.row.id, [merged])
      })
      /** Keeps what a tool returned, instead of the oldest ones. What can't be kept is only named in its output. */
      const withImages = Effect.fnUntraced(function* (thread: Live, item: Item, seen: ReadonlyArray<string>) {
        if (item.content._tag !== 'Tool') return item
        const { id } = thread.row
        const added = yield* Effect.forEach(seen, (base64) => Effect.option(images.add(id, base64)))
        const kept = added.flatMap(Option.toArray)
        if (kept.length === 0) return item
        const all = [...thread.transcript.items.flatMap(imagesSeen), ...kept]
        // Those before were deleted when these came.
        for (const old of all.slice(-MOST_SEEN - kept.length, -MOST_SEEN)) yield* images.remove(id, old)
        return { ...item, content: { ...item.content, images: kept } }
      })
      const withQuotes = Effect.fnUntraced(function* (thread: Live, item: Item) {
        const { content } = item
        if (content._tag !== 'Findings') return item
        const cwd = yield* Effect.option(folderOf({ projectId: thread.row.projectId, threadId: thread.row.id }))
        if (Option.isNone(cwd)) return item
        const findings = yield* Effect.promise(() => quoted(cwd.value, content.findings))
        return { ...item, content: { ...content, findings } }
      })
      /** A quit saves what was streamed so far, but a crash or a power cut gives no time for that. */
      const saveGrown = Effect.suspend(() =>
        Effect.forEach(
          [...live.values()].filter(({ grown }) => grown.size > 0),
          ({ grown, row, transcript }) => {
            const items = transcript.items.filter(({ id, status }) => status === 'running' && grown.has(id))
            grown.clear()
            return Effect.ignoreCause(store.saveItems(row.id, items))
          },
          { discard: true },
        ),
      )
      yield* saveGrown.pipe(Effect.repeat(Schedule.spaced('10 seconds')), Effect.forkIn(scope))

      const addItem = (thread: Live, content: ItemContent, status: ItemStatus = 'completed') =>
        putItem(thread, { id: ItemId.make(randomUUID()), status, content })

      const saveRow = (thread: Live, patch: Partial<ThreadRow>) => {
        thread.row = { ...thread.row, ...patch }
        return store.saveThread(thread.row)
      }
      /** Saves what the user chose. What can't be saved is not in force either: the window shows the old choice then. */
      const choose = (thread: Live, patch: Partial<ThreadRow>) => {
        const old = thread.row
        // At once, so that no turn starts with the old choice.
        thread.row = { ...old, ...patch }
        const undo = Effect.sync(() => {
          const keys = Object.keys(patch) as Array<keyof ThreadRow>
          // Something else may have been chosen meanwhile.
          const unsaved = keys.filter((key) => thread.row[key] === patch[key])
          thread.row = { ...thread.row, ...Object.fromEntries(unsaved.map((key) => [key, old[key]])) }
        })
        return Effect.suspend(() => saveRow(thread, {})).pipe(
          Effect.onError((cause) => (Cause.hasDies(cause) ? undo : Effect.void)),
        )
      }

      /** Changes a thread for good, and then in the window. */
      const update = (thread: Live, patch: Partial<ThreadRow>, save = saveRow) =>
        Effect.andThen(save(thread, patch), patchThread(thread.row.id, forWindow(patch)))

      const saveProviderThread = (thread: Live) => {
        const providerThreadId = thread.session?.api.providerThreadId
        const { account, copyOf, providerThreadOf, upTo } = thread.row
        const { turn } = thread
        const known = turn?.at === 'sent' && !turn.woken ? { upTo: null, copyOf: null } : {}
        if (
          providerThreadId === undefined ||
          (account === providerThreadOf && providerThreadId === thread.row.providerThreadId)
        )
          return Object.keys(known).length === 0 || (upTo === null && copyOf === null)
            ? Effect.void
            : update(thread, known)
        // What the old conversation used says nothing about this one.
        const { moves } = thread.row
        const isHere = moves?.isConversationLeft && { moves: { ...moves, isConversationLeft: false } }
        return update(thread, { providerThreadId, providerThreadOf: account, context: null, ...known, ...isHere })
      }

      /**
       * From the agent that used it last, which saves starting one just for this. Any other Claude may answer with what
       * was so a minute ago.
       */
      const usageOf = Effect.fnUntraced(function* (id: AccountId, last?: Live) {
        const running = [...live.values()].filter(({ row, session }) => row.account === id && session)
        const { session } = last ?? running.toSorted((a, b) => b.endedAt - a.endedAt)[0] ?? {}
        const known = session?.api.usage
        const ask = accounts.usage(id)
        return yield* known ? Effect.catch(known, () => ask) : ask
      })

      /** Not every agent says which limit it was, but the account does. */
      const withLimit = Effect.fnUntraced(function* (thread: Live, failure: Failure) {
        const { obstacle, reason } = failure
        if (obstacle?._tag !== 'Limit' || obstacle.resetsAt !== null) return failure
        const limits = yield* usageOf(thread.row.account, thread).pipe(
          Effect.map(({ limits }) => limits),
          Effect.timeout('10 seconds'),
          Effect.catchCause(() => Effect.succeed([])),
        )
        const reached = limitReached(limits, yield* Clock.currentTimeMillis)
        if (!reached) return failure
        const { model, period, resetsAt } = reached
        return { reason, obstacle: { _tag: 'Limit', limit: { period, model }, resetsAt } } satisfies Failure
      })

      /** Lets a chat go on when its limit was lifted early, by what its account had used at `since`. */
      const lift = Effect.fnUntraced(function* (id: ThreadId, use: PlanUse, since: number) {
        const thread = yield* open(id)
        const state = stateOf(id)
        const item = liftedIn(thread.transcript.items, since)
        if (!item || state._tag !== 'Failed' || !isLifted({ ...thread.row, state }, use, since)) return
        yield* setState(id, { ...state, obstacle: item.content.obstacle })
        const queue = thread.row.queue.map((next) =>
          next.at === undefined || next.signIn !== undefined ? next : { ...next, at: since },
        )
        yield* update(thread, { queue })
        yield* putItem(thread, item)
        yield* PubSub.publish(lifted, id)
      }, Effect.uninterruptible)

      /** Whether the user has to be told of what happens in a thread. */
      const isMissed = ({ row }: Live) => {
        if (row.archived) return false
        if (!lookedAt.includes(row.id)) return true
        // They may have left the Mac by now, which shows later.
        seen.set(row.id, Date.now())
        return false
      }

      /** The window hears of it once the check is done. */
      const noteMissed = (thread: Live) =>
        Effect.suspend(() => {
          if (!isMissed(thread)) return Effect.void
          return (isChecking(stateOf(thread.row.id)) ? saveRow : update)(thread, { unread: newsAt(thread.row) })
        })

      /** For every end of an agent but a quit: the chat says what went with it, and after a timer offers to go on. */
      const loseLeft = Effect.fnUntraced(function* (thread: Live, how: string) {
        const { id } = thread.row
        const chat = SubscriptionRef.getUnsafe(workspace).threads.find((it) => it.id === id)
        const now = yield* Clock.currentTimeMillis
        const left = chat && leftIn(chat, now)
        if (chat && isAhead(chat.timer, now)) thread.lostTimer = true
        yield* patchThread(id, NOTHING_LEFT)
        if (!left) return
        const lost = lostItem(how, left)
        // It is shown even if it can't be saved, and the agent has to stop all the same.
        yield* Effect.ignoreCause(putItem(thread, lost), { log: 'Error' })
        if (isActive(stateOf(id))) return
        // Otherwise `settle` says so.
        if (left.isWaiting && !isChecking(stateOf(id))) yield* setState(id, stateAtStart(thread.row, [lost]))
        yield* Effect.ignoreCause(noteMissed(thread), { log: 'Error' })
      })

      /**
       * Takes the session from a thread, so that its next turn starts a new one. The agent stops in the background. `how`
       * begins what the chat says if that ends anything.
       */
      const drop = (thread: Live, how: string) => {
        const { session, shortening } = thread
        thread.session = thread.shortening = null
        const end = (of: Scope.Closeable) => Effect.forkIn(Scope.close(of, Exit.void), scope)
        const alone = shortening ? Effect.asVoid(end(shortening)) : Effect.void
        return session ? alone.pipe(Effect.andThen(end(session.scope)), Effect.andThen(loseLeft(thread, how))) : alone
      }

      const tellFinished = ({ row }: Live, since: ItemId | null, ended: Finished['ended']) =>
        since === null || (row.archived && !undoable.has(row.id))
          ? Effect.void
          : Effect.asVoid(PubSub.publish(finished, { threadId: row.id, since, ended }))

      /** Ends the turn of a thread that can't be saved, or it would seem to work for ever. */
      const giveUp = Effect.fnUntraced(function* (thread: Live, cause: Cause.Cause<unknown>) {
        yield* Effect.logError('gave up a turn', cause)
        const { id } = thread.row
        const since = thread.workingSince
        const reason = whyFailed(cause)
        yield* drop(thread, FAILED_TO_SAVE)
        // Also one that is still starting.
        thread.turn = null
        thread.stopped = true
        thread.steering.clear()
        thread.handed.clear()
        thread.workingSince = null
        for (const approval of thread.transcript.approvals)
          yield* emit(thread, { _tag: 'ApprovalRemoved', id: approval.id })
        for (const item of thread.transcript.items)
          if (item.status === 'running') yield* emit(thread, { _tag: 'ItemUpserted', item: interruptIfRunning(item) })
        const obstacle = thread.lostTimer && ({ obstacle: { _tag: 'CutOff' } } as const)
        const last = thread.transcript.items.at(-1)?.content
        if (last?._tag !== 'Notice' || last.text !== reason) {
          const content = { _tag: 'Notice', text: reason, ...obstacle } as const
          yield* emit(thread, {
            _tag: 'ItemUpserted',
            item: { id: ItemId.make(randomUUID()), status: 'failed', content, at: yield* Clock.currentTimeMillis },
          })
        }
        // Saved with whatever can be saved next.
        const unread = isMissed(thread) ? newsAt(thread.row) : thread.row.unread
        const worked = workedUntil(thread, yield* Clock.currentTimeMillis)
        thread.row = { ...thread.row, unread, worked }
        const { queue } = thread.row
        // First, as the state may not say that it failed.
        yield* setHalted(id, true)
        yield* patchThread(id, {
          queue,
          handed: [],
          guess: null,
          unread,
          worked,
          state: endedAs({ reason, ...obstacle }, thread.row),
        })
        yield* Effect.ignoreCause(noteWorking)
        yield* tellFinished(thread, since, 'failed')
        return reason
      })
      const orGiveUp = <A, E>(thread: Live, effect: Effect.Effect<A, E>) =>
        Effect.catchCauseIf(effect, Cause.hasDies, (cause) =>
          Effect.flatMap(giveUp(thread, cause), (message) => new Rejected({ message })),
        )

      const endTurn = (thread: Live, reported: Failure | null, left: ReadonlyArray<ItemId> = []) =>
        Effect.ignore(orGiveUp(thread, finishTurn(thread, reported, left)))
      const finishTurn = Effect.fnUntraced(function* (
        thread: Live,
        reported: Failure | null,
        left: ReadonlyArray<ItemId>,
      ) {
        // At once, as two may tell of the same end.
        thread.turn = null
        const { offered } = thread
        thread.offered = null
        thread.heldBack.clear()
        // Nothing goes on by itself any more. A message that wasn't read can be sent again, which is better.
        const isCutOff = thread.lostTimer && !thread.transcript.items.some(isOnItsWay)
        const failure =
          reported &&
          (yield* withLimit(thread, {
            ...(isCutOff && { obstacle: { _tag: 'CutOff' } }),
            ...reported,
          }))
        for (const approval of thread.transcript.approvals)
          yield* emit(thread, { _tag: 'ApprovalRemoved', id: approval.id })
        for (const asked of thread.asking.values()) yield* Deferred.succeed(asked, null)
        thread.asking.clear()
        // Codex leaves a command open that goes on in the background.
        const goesOn = failure === null && !thread.stopped
        for (const item of thread.transcript.items)
          if (item.status === 'running')
            yield* putItem(
              thread,
              (item.content._tag === 'Command' && (goesOn || left.includes(item.id))) ||
                // Not every turn says that it begins: Codex's `/compact` doesn't.
                (isOnItsWay(item) && goesOn)
                ? { ...item, status: 'completed' }
                : interruptIfRunning(failure === null ? item : failIfUnsent(item)),
            )
        if (failure !== null) {
          const { obstacle, reason: text } = failure
          yield* addItem(thread, { _tag: 'Notice', text, ...(obstacle && { obstacle }) }, 'failed')
        }
        const { id } = thread.row
        const { startedAt, steering, stopped, wokenAt, workingSince } = thread
        const { items } = thread.transcript
        // A step says so itself, also with others after it, and so does what the app sent. Other text just ends.
        const lastText = items.findLastIndex(({ content }) => 'text' in content && !('by' in content))
        const isTold = items.slice(lastText + 1).some(({ status }) => status === 'interrupted')
        if (stopped && failure === null && !isTold) yield* addItem(thread, { _tag: 'Notice', text: Transcript.STOPPED })
        // It was about this turn: an agent can start the next one by itself. Putting files back asks for it at its end.
        thread.stopped = thread.restoring !== null && (stopped || failure !== null)
        // What it didn't read, it never gets.
        thread.handed.clear()
        yield* tellHanded(thread)
        yield* patchThread(id, { guess: null })
        const wasHalted = halted.has(id)
        if (stopped || failure !== null) yield* setHalted(id, true)
        thread.endedAt = yield* Clock.currentTimeMillis
        // Whoever stops a message right after sending it knows.
        const isNews =
          !isAskedToReview(items) &&
          !(stopped && Date.now() - startedAt < 5_000) &&
          !(failure !== null && isKnown(thread.row)) &&
          isMissed(thread)
        if (stopped) seen.delete(id)
        // What was cut off is no reply yet: that comes with the turn that goes on.
        if (isNews && failure === null && !stopped && thread.row.unreadFrom === null) {
          const asked = thread.transcript.items.findLast(Transcript.beginsTurn)
          yield* update(thread, { unreadFrom: asked?.id ?? null })
        }
        const isOver = failure === null && !stopped
        const { moves } = thread.row
        const mayGo = moves?.line?.waits || (isOver && mayBeElsewhere(items, moves?.since ?? null))
        if (mayGo && !thread.restoring)
          yield* goWithWork(thread).pipe(
            Effect.timeout(undoPatience),
            Effect.catchCause((cause) => Effect.logWarning('not seen where the work went on', cause)),
          )
        // The user can press Stop while it looks, so that what is queued doesn't go.
        const isGood = isOver && !thread.stopped
        if (isOver && !isGood) yield* setHalted(id, true)
        // One with a time waits for that, also when the agent woke before it.
        const next = thread.row.queue.find(({ at }) => at === undefined)
        const isDone = isGood && !(wokenAt !== null && halted.has(id))
        if (isDone) yield* tickLine(thread)
        const isOpen = workingSince !== null && !thread.row.archived && isDecided(thread.row)
        const forCheck = isDone && isOpen && !thread.held && steering.size === 0 && isChecked(thread.row)
        if (next && !thread.restoring && !forCheck && (steering.size > 0 || (isGood && !thread.held))) {
          // How a command of theirs ended answers no question, so that stays open.
          if (offered && next.ran && isGood) yield* offerReplies(thread, offered)
          // Never idle in between: nothing else may start a turn, and nobody has to be told that this one is done.
          yield* setState(id, { _tag: 'Starting' })
          return yield* beginQueued(thread, next)
        }
        thread.workingSince = null
        yield* noteWorking
        const unread = isNews ? newsAt(thread.row) : thread.row.unread
        const worked = workedUntil(thread, thread.endedAt)
        yield* saveRow(thread, { unread, worked })
        if (offered && isGood && !(forCheck && next && !next.ran)) yield* offerReplies(thread, offered)
        yield* noteAsks(thread, true)
        const ended = endedAs(failure, thread.row)
        const patch =
          isDone && isOpen
            ? // What was unread before stays so until it is read.
              { worked, state: unsettled(forCheck ? 'queue' : true, thread) }
            : {
                unread,
                worked,
                // At once, or a quit that waits for it would go now. A limit can last for hours.
                state:
                  isOpen && ended._tag === 'Failed' && ended.obstacle?._tag !== 'Limit'
                    ? { ...ended, triesAgain: true as const }
                    : ended,
              }
        if (thread.restoring) thread.restoring = patch.state
        yield* patchThread(id, thread.restoring ? { ...patch, state: RESTORING } : patch)
        yield* tellFinished(thread, workingSince, failure !== null ? 'failed' : isDone ? 'done' : 'cut')
        if (failure?.obstacle?._tag === 'Limit' && !stopped && !wasHalted) yield* PubSub.publish(limited, id)
      })

      /** Marks the line of a list that the agent was at as done. */
      const tickLine = (thread: Live) => {
        const open = openLineIn(thread.transcript.items)
        if (open === null) return Effect.void
        const list = { ...open.list, done: true as const }
        return putItem(thread, { ...open.item, content: { ...open.content, list } })
      }

      const noteAsks = (thread: Live, rests = false) =>
        Effect.suspend(() => {
          // Nobody is to answer a reviewer, who goes on without it.
          const asks = isAskedToReview(thread.transcript.items)
            ? null
            : askedLast(thread.transcript.items, waitingOf(thread), rests)
          return asks === thread.row.asks ? Effect.void : saveRow(thread, { asks })
        })
      /** Not beside a plan, which has buttons of its own. */
      const offerReplies = Effect.fnUntraced(function* (thread: Live, { by, offer }: NonNullable<Live['offered']>) {
        const { items } = thread.transcript
        const turn = items.slice(items.findLastIndex(Transcript.beginsTurn) + 1)
        const item = turn.find(({ id }) => id === by)
        if (item?.content._tag !== 'AgentMessage' || turn.some(({ content }) => content._tag === 'Proposal')) return
        yield* putItem(thread, { ...item, content: { ...item.content, ...offer } })
      })
      /** Leaves the question without an answer. */
      const dropReplies = Effect.fnUntraced(function* (thread: Live) {
        for (const item of thread.transcript.items)
          if (item.content._tag === 'AgentMessage' && item.content.replies) yield* putItem(thread, withoutReplies(item))
        yield* noteAsks(thread, !isActive(stateOf(thread.row.id)))
      })
      const restOf = ({ rest, transcript }: Live) =>
        transcript.items.some(({ id, status }) => id === rest?.by && status === 'running') &&
        rest && { retry: { _tag: 'Resting' as const, until: rest.until } }
      const asksOf = ({ row: { asks } }: Live) => asks !== null && { asks }
      const refreshRunning = Effect.fnUntraced(function* (thread: Live) {
        const { id } = thread.row
        yield* noteAsks(thread)
        const [approval] = thread.transcript.approvals
        if (!approval) return yield* setState(id, { _tag: 'Running', ...restOf(thread), ...asksOf(thread) })
        const before = stateOf(id)
        const since = before._tag === 'AwaitingApproval' ? before.since : Date.now()
        return yield* setState(id, { _tag: 'AwaitingApproval', since, approvalId: approval.id })
      })

      /** After a change in which messages the agent has, as one of them may be the answer. */
      const tellAsks = (thread: Live) =>
        Effect.suspend(() => {
          const state = stateOf(thread.row.id)
          if (state._tag !== 'Running') return Effect.void
          const { asks: _, ...rest } = state
          return Effect.andThen(
            noteAsks(thread),
            Effect.suspend(() => setState(thread.row.id, { ...rest, ...asksOf(thread) })),
          )
        })

      /** Something came, so it no longer waits to try again. */
      const goesOn = (thread: Live) =>
        Effect.suspend(() => {
          const state = stateOf(thread.row.id)
          const waits = state._tag === 'Running' && state.retry
          // Only its end ends a rest: a command in the background can print something meanwhile.
          return waits && !(waits._tag === 'Resting' && restOf(thread)) ? refreshRunning(thread) : Effect.void
        })

      const patchProject = (id: ProjectId, patch: Partial<Project>) =>
        SubscriptionRef.update(workspace, (w) => ({
          ...w,
          projects: w.projects.map((project) => (project.id === id ? { ...project, ...patch } : project)),
        }))
      const setAllowed = Effect.fnUntraced(function* (
        id: ProjectId,
        change: (allowed: ReadonlyArray<string>) => string[],
      ) {
        const allowed = change((yield* findProject(id)).allowed)
        yield* store.setAllowed(id, allowed)
        yield* patchProject(id, { allowed })
      })

      /** Null when the project allows it and the agent has been told so. Otherwise what is left to ask. */
      const withProject = Effect.fnUntraced(
        function* (thread: Live, { approval, command }: Extract<ProviderEvent, { _tag: 'ApprovalRequested' }>) {
          if (approval._tag !== 'Action' || !command) return approval
          const { id: threadId, projectId } = thread.row
          const { allowed } = yield* findProject(projectId)
          const folder = yield* folderOf({ projectId, threadId })
          const rules = missingRules(command.line, allowed, folder, command.cwd)
          if (rules === null) return approval
          // It still runs where it did before the chat moved, for which these rules aren't.
          if (thread.session && thread.session.projectId !== projectId) return approval
          // What the user allowed was their own project's code, not a stranger's under the same name.
          if (yield* Effect.provideService(isStrange(folder), Exec, exec)) return approval
          for (const at of foldersOf(command.line, command.cwd ?? folder))
            if (yield* Effect.promise(() => mayHideRepo(folder, at))) return approval
          if (rules.length === 0 && thread.session) {
            yield* thread.session.api.respond(approval.id, 'accept')
            return null
          }
          const options = approval.options.filter((option) => option !== 'decline')
          return { ...approval, rules, options: [...options, 'acceptInProject' as const, 'decline' as const] }
        },
        // Asking is always right.
        (effect, _, { approval }) => Effect.orElseSucceed(effect, () => approval),
      )

      const addProject = Effect.fn('Threads.addProject')(function* (input: string, own?: Pick<Project, 'id' | 'name'>) {
        const path = yield* folderAt(input)
        const { projects } = SubscriptionRef.getUnsafe(workspace)
        const known = projects.find(({ id }) => id === own?.id) ?? (yield* projectAt(path))
        if (known) return known
        const nothing = { allowed: [], reviewers: [] }
        const project: Project = { id: ProjectId.make(randomUUID()), name: basename(path), ...own, path, ...nothing }
        yield* store.addProject(project)
        yield* SubscriptionRef.update(workspace, (w) => ({ ...w, projects: [...w.projects, project] }))
        return project
      }, projects.withPermit)

      /** Undefined when git knows of none there. */
      const worktreeAt = (project: string, path: string) =>
        Effect.gen(function* () {
          const found = (yield* listWorktrees(project, [])).find((other) => other.path === path)
          return found && { path, base: yield* baseOf(project, found.branch) }
        }).pipe(
          Effect.provideService(Exec, exec),
          Effect.orElseSucceed(() => undefined),
        )

      const leavers: Array<Leaver> = []
      /** The agent goes along with its conversation, once nothing that it left running would end with it. */
      const goTo = Effect.fnUntraced(function* (
        thread: Live,
        { projectId, worktree }: Pick<Thread, 'projectId' | 'worktree'>,
        patch: Partial<Moves>,
        isNewBranch = false,
      ) {
        const { id, moves, projectId: before } = thread.row
        const isOther = projectId !== before
        const { path } = yield* findProject(before)
        const cwd = yield* Effect.orElseSucceed(folderOf({ projectId: before, threadId: id }), () => path)
        const leave = isOther
          ? yield* memory.leave(cwd).pipe(Effect.mapError(({ message }) => new Rejected({ message })))
          : (seen: Seen) => seen
        /** Whichever conversation goes on has to hear of it. */
        const afterwards = <A extends Pick<ThreadRow, 'sharedSeen'>>(one: A) => ({
          ...one,
          sharedSeen: one.sharedSeen && leave(one.sharedSeen),
        })
        for (const tidy of leavers) yield* tidy(id, isOther ? 'project' : isNewBranch ? 'branch' : 'folder')
        const left = isOther ? [...new Set([...(moves?.left ?? []), path])] : (moves?.left ?? [])
        const { sharedSeen, short, wholes } = thread.row
        yield* update(thread, {
          projectId,
          worktree,
          away: {},
          ...afterwards({ sharedSeen }),
          short: short && afterwards(short),
          wholes: wholes.map(afterwards),
          moves: { ...fromHere(moves, thread.transcript.items), ...patch, left, isConversationLeft: true },
        })
      }, Effect.uninterruptible)
      const goAlong = Effect.fnUntraced(function* (thread: Live, { folder, repo }: WorkPlace, byItself = false) {
        const { projectId, worktree } = thread.row
        const { id, path } = yield* addProject(repo)
        const there = folder === path ? null : yield* worktreeAt(path, folder)
        if (there === undefined) return yield* new Rejected({ message: `There is no worktree in ${folder} any more.` })
        const line = { _tag: 'Moved', from: { projectId, worktree }, waits: false } as const
        yield* goTo(thread, { projectId: id, worktree: there }, { line, ...(byItself && { hasGone: true }) })
      })
      const goBack = Effect.fnUntraced(function* (thread: Live, { from }: Extract<MoveLine, { _tag: 'Moved' }>) {
        const { moves, projectId, worktree } = thread.row
        if (from.worktree && !(yield* isFolder(from.worktree.path)))
          return yield* new Rejected({ message: `This chat’s folder is gone: ${from.worktree.path}` })
        yield* findProject(from.projectId)
        const { path } = yield* findProject(projectId)
        const places = [worktree?.path ?? path, ...(projectId === from.projectId ? [] : [path])]
        yield* goTo(thread, from, { line: null, never: [...(moves?.never ?? []), ...places] })
      })
      const patchMoves = (thread: Live, patch: Partial<Moves>) =>
        update(thread, { moves: { ...NO_MOVES, ...thread.row.moves, ...patch } })

      /** At the end of a turn, before anything else begins. */
      const goWithWork = Effect.fnUntraced(
        function* (thread: Live) {
          const { id, moves, permission, projectId } = thread.row
          const line = moves?.line ?? null
          if (line?.waits) {
            return yield* (line._tag === 'Asks' ? goAlong(thread, line) : goBack(thread, line)).pipe(
              Effect.catch(({ message }) =>
                Effect.andThen(
                  patchMoves(thread, { line: { ...line, waits: false } }),
                  addItem(thread, { _tag: 'Notice', text: message }, 'failed'),
                ),
              ),
            )
          }
          const cwd = yield* folderOf({ projectId, threadId: id })
          const { path } = yield* findProject(projectId)
          const work = yield* findWork(thread.transcript.items, moves?.since ?? null, cwd)
          if (!work || (line?._tag === 'Asks' && line.folder === work.folder)) return
          const never = moves?.never ?? []
          if (never.includes(work.folder) || (work.repo !== path && never.includes(work.repo))) return
          const mayGo = permission === 'full' && !moves?.hasGone && (yield* projectAt(work.repo)) !== null
          // A stranger's code must not send a chat anywhere, nor get one.
          if (mayGo && !(yield* seemsStrange(cwd)) && !(yield* seemsStrange(work.folder)))
            return yield* goAlong(thread, work, true)
          yield* patchMoves(thread, { line: { _tag: 'Asks', ...work, waits: false } })
        },
        Effect.provideService(Exec, exec),
      )

      /**
       * After its agent, which goes on with the same conversation. Those of others stay behind. Only to where git says
       * that the project has a worktree.
       */
      const follow = Effect.fnUntraced(function* (thread: Live, to: string) {
        const { id, projectId, worktree: before } = thread.row
        const say = (text: string) => addItem(thread, { _tag: 'Notice', text })
        const go = Effect.fnUntraced(function* (worktree: Worktree | null) {
          for (const tidy of leavers) yield* tidy(id, 'folder')
          const moves = fromHere(thread.row.moves, thread.transcript.items)
          // What it asked was about the work before this, unless the user has said yes.
          const line = moves.line?._tag === 'Asks' && !moves.line.waits ? null : moves.line
          yield* update(thread, { worktree, away: {}, moves: { ...moves, line } })
        })
        const path = yield* realOf(to)
        const project = yield* findProject(projectId)
        if (path === (yield* realOf(project.path))) {
          if (before === null) return
          yield* go(null)
          return yield* say(BACK_IN_PROJECT)
        }
        if (path === before?.path) return
        const worktree = yield* worktreeAt(project.path, path)
        if (!worktree)
          return yield* say(
            `The agent now works in ${path}, which is no worktree of this project. This chat’s files, changes and undo stay where they were.`,
          )
        yield* go(worktree)
        yield* say(`${WORKS_IN}${basename(path)}.`)
      })

      const markReceived = Effect.fnUntraced(function* (thread: Live) {
        for (const item of thread.transcript.items.filter(isOnItsWay))
          yield* putItem(thread, { ...item, status: 'completed' })
      })

      const onEvent = Effect.fnUntraced(function* (thread: Live, event: ProviderEvent) {
        switch (event._tag) {
          case 'TurnStarted':
            if (thread.session) thread.session.inTurn = true
            // Not earlier: a conversation without a turn can't be resumed.
            yield* saveProviderThread(thread)
            thread.turn ??= { at: 'sent', calledOff: yield* Deferred.make<void>(), asksUntil: null, woken: true }
            // The agent's own, just before it gets the message.
            if (thread.turn.at !== 'sent') return
            yield* markReceived(thread)
            // Something the agent left running can wake it.
            if (thread.workingSince === null) {
              const message = thread.transcript.items.findLast(Transcript.beginsTurn)
              thread.workingSince = message?.id ?? null
              // Stop can come just after the turn before it had ended.
              thread.stopped = false
              thread.startedAt = Date.now()
              thread.held = besideSignIn(thread.row.queue).length > 0 && !queuesForCheck(stateOf(thread.row.id))
              const now = yield* Clock.currentTimeMillis
              thread.wokenAt = now
              const from = (isChecking(stateOf(thread.row.id)) ? thread.row.worked?.from : undefined) ?? now
              yield* update(thread, { worked: { from, to: null } })
              yield* noteWorking
            }
            return yield* refreshRunning(thread)
          case 'TurnEnded':
            if (thread.session) thread.session.inTurn = false
            // The turn may have replaced the conversation.
            yield* saveProviderThread(thread)
            if (thread.turn && thread.turn.at !== 'sent') return
            return yield* endTurn(thread, event.failure, event.goesOn)
          case 'Steered': {
            const message = thread.row.queue.find(({ id }) => id === event.id)
            if (!message) return
            const { images, text, upTo } = message
            thread.handed.delete(event.id)
            thread.steering.delete(event.id)
            // The user is back.
            if (thread.turn) thread.turn.asksUntil = null
            yield* setHalted(thread.row.id, false)
            thread.startedAt = Date.now()
            const content = {
              _tag: 'UserMessage',
              text,
              ...(images.length > 0 && { images }),
              during: true,
              ...(upTo !== undefined && { upTo }),
            } as const
            // Taken from the queue last, as in `beginQueued`.
            return yield* Effect.uninterruptible(
              Effect.andThen(
                addItem(thread, content),
                // With this something else was sent, so what had a time goes too.
                Effect.suspend(() =>
                  update(thread, {
                    queue: thread.row.queue.filter(({ at, id }) => id !== event.id && at === undefined),
                  }),
                ),
              ).pipe(Effect.andThen(tellHanded(thread)), Effect.andThen(Effect.suspend(() => refreshRunning(thread)))),
            )
          }
          case 'Retrying':
            if (stateOf(thread.row.id)._tag !== 'Running') return
            return yield* event.retry === null
              ? refreshRunning(thread)
              : setState(thread.row.id, { _tag: 'Running', retry: event.retry, ...asksOf(thread) })
          case 'ItemUpdated': {
            yield* goesOn(thread)
            const before = thread.transcript.items.findLast(({ id }) => id === event.item.id)
            // Something after it, so it was no end.
            if (!before) thread.offered = null
            const item = withoutReplies(event.item)
            if (event.item.content._tag === 'AgentMessage') {
              thread.heldBack.delete(item.id)
              const { text: _, ...offer } = takeReplies(event.item.content.text)
              thread.offered = offer.replies.length > 0 ? { by: item.id, offer } : null
            }
            const whole = yield* withQuotes(thread, event.seen ? yield* withImages(thread, item, event.seen) : item)
            for (const it of reported(thread.transcript.items, whole)) yield* putItem(thread, it)
            if (event.restsUntil !== undefined) thread.rest = { by: item.id, until: event.restsUntil }
            if (thread.rest?.by === item.id && stateOf(thread.row.id)._tag === 'Running') yield* refreshRunning(thread)
            if (event.item.content._tag === 'AgentMessage' && event.item.content.asks) yield* refreshRunning(thread)
            // It went on after its turn, which `finishTurn` calls completed. Claude hears of the end, and wakes for it.
            const { content, status } = event.item
            const wasLeft = before?.status === 'completed' && thread.row.provider !== 'claude'
            if (content._tag !== 'Command' || !wasLeft || (status !== 'completed' && status !== 'failed')) return
            const text = `${status === 'failed' ? 'Failed' : 'Done'}: ${firstLine(content.command)}`
            yield* addItem(thread, {
              _tag: 'Notice',
              text,
              news: true,
              ended: item.id,
              ...(status === 'failed' && { waits: true }),
            })
            // The end of a turn says so itself.
            return yield* isActive(stateOf(thread.row.id)) ? Effect.void : Effect.ignore(markUnread(thread.row.id))
          }
          case 'CommandEnded': {
            const item = thread.transcript.items.findLast(({ id }) => id === event.itemId)
            // One that still runs is about to get its result, which says more.
            if (item?.content._tag !== 'Command' || item.status === 'running') return
            const output = [item.content.output, event.said].filter(Boolean).join('\n')
            return yield* putItem(thread, { ...item, status: event.status, content: { ...item.content, output } })
          }
          case 'CallEnded': {
            const { call } = event
            if (call._tag === 'Tool') {
              const sent = sentBy(call.tool, call.input, call.output, yield* store.ticketAddress(thread.row.projectId))
              return sent && (yield* addItem(thread, sent))
            }
            const show = Effect.fnUntraced(function* () {
              const { id: threadId, projectId } = thread.row
              const deeds = folderOf({ projectId, threadId }).pipe(Effect.flatMap((folder) => deedsOf(folder, call)))
              for (const deed of yield* Effect.orElseSucceed(deeds, () => [])) {
                const { items } = thread.transcript
                const turn = items.slice(items.findLastIndex(Transcript.beginsTurn) + 1)
                if (!saysAlready(turn, deed))
                  yield* addItem(thread, { _tag: 'Did', deed, ...(call.step && { step: call.step }) })
              }
              if (call._tag === 'Edit') return
              // Without an answer from GitHub nobody knows what arrived.
              for (const it of yield* Effect.orElseSucceed(findWritten(call.output, call.since), () => [])) {
                const sent = unseen(thread.transcript.items, it)
                if (sent) yield* addItem(thread, sent)
              }
            })
            return yield* Effect.forkIn(Effect.provideService(show(), Exec, exec), thread.scope)
          }
          case 'CommandChanged': {
            const began = thread.transcript.items.findLast(({ id }) => id === event.command)?.at ?? thread.startedAt
            // Nobody can tell its edits from those of another chat that was busy in the same folder meanwhile.
            const busy = SubscriptionRef.getUnsafe(workspace).threads.filter(
              ({ id, state }) => id !== thread.row.id && (isActive(state) || (live.get(id)?.endedAt ?? 0) >= began),
            )
            const { id: threadId, projectId } = thread.row
            const isAlone =
              busy.length === 0 ||
              (yield* folderOf({ projectId, threadId }).pipe(
                Effect.flatMap((cwd) => findBeside(cwd, busy)),
                Effect.match({ onSuccess: (other) => other === null, onFailure: () => false }),
              ))
            if (!isAlone) return
            // As of then, as it may have committed them itself.
            return yield* putItem(thread, {
              id: ItemId.make(event.command + CHANGES),
              status: 'completed',
              content: { _tag: 'FileChange', changes: event.changes },
              at: began,
            })
          }
          case 'ItemDelta': {
            yield* goesOn(thread)
            const { itemId } = event
            const held = thread.heldBack.get(itemId) ?? ''
            const content =
              held || event.text.includes('<')
                ? thread.transcript.items.findLast(({ id }) => id === itemId)?.content
                : undefined
            const { shown, ...rest } =
              content?._tag === 'AgentMessage' || content?._tag === 'Proposal'
                ? holdBack(content.text, held + event.text)
                : { shown: event.text, held: '' }
            if (rest.held) thread.heldBack.set(itemId, rest.held)
            else thread.heldBack.delete(itemId)
            if (shown === '') return
            thread.grown.add(itemId)
            return yield* emit(thread, { ...event, text: shown })
          }
          case 'Moved':
            // The project was deleted meanwhile.
            return yield* Effect.ignore(follow(thread, event.path))
          case 'Notice': {
            const isReset = event.text === Transcript.clearedBy(thread.row.provider)
            // What the user had it forget doesn't come back.
            if (isReset && thread.row.wholes.length > 0) yield* update(thread, { wholes: [] })
            return yield* addItem(thread, event)
          }
          case 'StartedOver':
            return yield* saveRow(thread, {
              sharedSeen: afterStartingOver(thread.row.sharedSeen, event.readsMemory),
            })
          case 'ContextUsed': {
            // Often only the parts are new, which the window asks for by itself.
            const { context } = thread.row
            const isSame = context?.used === event.context?.used && context?.size === event.context?.size
            yield* (isSame ? saveRow : update)(thread, { context: event.context })
            yield* PubSub.publish(refilled, thread.row.id)
            return
          }
          case 'BackgroundChanged':
            return yield* patchThread(thread.row.id, { background: event.tasks })
          case 'TaskPrinted':
            return yield* emit(thread, event)
          case 'TimerChanged':
            return yield* patchThread(thread.row.id, { timer: event.timer })
          case 'Guessed':
            // Too late once the next turn has begun.
            return thread.turn === null ? yield* patchThread(thread.row.id, { guess: event.text }) : undefined
          case 'TokensUsed': {
            const message = thread.transcript.items.findLast(({ content }) => content._tag === 'UserMessage')
            if (!message) return
            const { account, id: threadId, projectId, provider } = thread.row
            return yield* store.countTokens({ threadId, turn: message.id, account, provider, projectId }, event)
          }
          case 'ApprovalRequested': {
            // The user may be away, and a review needs no more than to read.
            if (isAskedToReview(thread.transcript.items) && thread.session)
              return yield* Effect.ignore(thread.session.api.respond(event.approval.id, 'decline'))
            const asked = yield* withProject(thread, event)
            if (asked === null) return
            const { turn } = thread
            const now = yield* Clock.currentTimeMillis
            const isFirst = turn != null && now < (turn.asksUntil ?? 0) && asked._tag === 'Questions' && !asked.by
            if (isFirst) turn.asksUntil = null
            const goesOn = asked._tag === 'Questions' && thread.row.provider === 'claude' && isKept(thread.row)
            const clock = isFirst
              ? ({ at: now + ALONE, does: 'skip' } as const)
              : goesOn
                ? ({ at: now + AWAY, does: 'goOn' } as const)
                : null
            yield* emit(thread, {
              _tag: 'ApprovalAdded',
              approval: asLegible({ ...asked, ...(clock && { clock }) }),
            })
            if (clock) yield* Effect.forkIn(endUntouched(thread, asked.id, clock.at - now, clock.does), thread.scope)
            return yield* refreshRunning(thread)
          }
          case 'ApprovalResolved':
            if (!thread.transcript.approvals.some((a) => a.id === event.id)) return
            yield* emit(thread, { _tag: 'ApprovalRemoved', id: event.id })
            return yield* refreshRunning(thread)
        }
      })

      const stopIdle = Effect.fnUntraced(function* (thread: Live) {
        const { endedAt, session } = thread
        if (session === null) return
        const isIdle = () =>
          thread.session === session && thread.endedAt === endedAt && !isActive(stateOf(thread.row.id))
        if (!isIdle() || (yield* Clock.currentTimeMillis) - endedAt < IDLE) return
        if (yield* session.api.isNeeded) return
        // A turn may have started meanwhile.
        if (!isIdle()) return
        // The list may be older than that answer.
        yield* patchThread(thread.row.id, NOTHING_LEFT)
        yield* drop(thread, 'Half an hour without a message ended')
      })
      yield* Effect.suspend(() => Effect.forEach([...live.values()], stopIdle, { discard: true })).pipe(
        Effect.repeat(Schedule.spaced('1 minute')),
        Effect.forkIn(scope),
      )

      /** Before a command that may throw away what is in no commit. Afterwards the chat says what went, and has it. */
      const watchLoss = (thread: Live, command: string) => {
        const { id, projectId } = thread.row
        /** Not worth holding up the agent for. */
        const inTime = <A>(work: Effect.Effect<A, Rejected, Exec>) =>
          Effect.forkIn(Effect.provideService(work, Exec, exec), scope).pipe(
            Effect.flatMap((working) =>
              Fiber.join(working).pipe(
                Effect.timeout(undoPatience),
                // Without waiting for it: what hangs may take a while to go, or not go at all.
                Effect.onError(() => Effect.forkIn(Fiber.interrupt(working), scope)),
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.as(Effect.logWarning('not seen what a command threw away', cause), null),
            ),
          )
        return Effect.gen(function* () {
          const seen = yield* inTime(Effect.flatMap(folderOf({ projectId, threadId: id }), seeUncommitted))
          if (seen === null) return null
          const line = ItemId.make(randomUUID())
          return Effect.gen(function* () {
            const lost = yield* inTime(
              Effect.tap(lostSince(seen), (paths) =>
                paths.length > 0 ? keepLost(seen, id, line, paths) : Effect.void,
              ),
            )
            if (lost === null || lost.length === 0) return
            const content = { _tag: 'ThrownAway', command: firstLine(command), paths: lost } as const
            yield* putItem(thread, { id: line, status: 'completed', content })
          })
        })
      }

      // A reviewer writes nothing, not even what every other agent may.
      const grantsOf = ({ transcript }: Live) =>
        isAskedToReview(transcript.items) ? [] : SubscriptionRef.getUnsafe(workspace).grants
      /** A scope for an agent of a thread's own, which the next one waits for the end of. */
      const roomFor = Effect.fnUntraced(function* ({ row: { account, id }, scope }: Live) {
        const sessionScope = yield* Scope.fork(scope)
        const session = { thread: id, account, stopped: yield* Deferred.make<void>() }
        sessions.add(session)
        // The first one added runs last.
        yield* Scope.addFinalizer(
          sessionScope,
          Effect.suspend(() => {
            sessions.delete(session)
            return Deferred.succeed(session.stopped, undefined)
          }),
        )
        return sessionScope
      })
      const startAgent = Effect.fnUntraced(function* (
        thread: Live,
        sessionScope: Scope.Closeable,
        how: Pick<SessionConfig, 'cwd' | 'grants' | 'isFromElsewhere' | 'resume' | 'whose'>,
      ) {
        const { cwd, whose } = how
        const { account: owner, id, isReview, permission, projectId, title } = thread.row
        const account = yield* accounts.find(owner)
        return yield* drivers[account.provider]
          .start({
            ...how,
            home: yield* accounts.home(account),
            permission,
            neverRules: Effect.map(store.neverRules, (all) =>
              // Of where the chat is by then: its agent may go on while it moves.
              all.filter((rule) => rule.projectId === null || rule.projectId === thread.row.projectId),
            ),
            where: Effect.suspend(() => folderOf({ projectId: thread.row.projectId, threadId: id })).pipe(
              Effect.orElseSucceed(() => cwd),
            ),
            aroundCommand: (command) => (mayThrowAway(command) ? watchLoss(thread, command) : Effect.succeed(null)),
            reminder: Effect.sync(() => reminderOf(thread.transcript.items)),
            env: { ...(yield* ports.envOf(projectId, cwd)), HEARTHSIDE_CHAT: id },
            title,
            tools: yield* tools
              .admit(id, account.provider, whose !== 'strange' && !isReview && projectId !== SCRATCH)
              .pipe(Scope.provide(sessionScope)),
          })
          .pipe(Scope.provide(sessionScope))
      })

      /** Null when the turn is called off first. */
      const connect = Effect.fnUntraced(function* (thread: Live, turn: Turn, before: Whose, memoryDir: string) {
        const orCalledOff = <A, E>(wait: Effect.Effect<A, E>) =>
          Effect.raceFirst(wait, Effect.as(Deferred.await(turn.calledOff), null))
        const grants = grantsOf(thread)
        const { moves, projectId, permission, provider, providerThreadId, providerThreadOf } = thread.row
        const cwd = yield* folderOf({ projectId, threadId: thread.row.id })
        const port = yield* ports.portOf(projectId, cwd)
        const { session: open } = thread
        // The port can wait: the agent may have gone to another folder itself, and left something running there.
        // The memory can't: once its folder is a link, after a move of the project, Codex runs nothing.
        // One of another project has another memory, which it is told of.
        const isOwn = open?.projectId === projectId
        const counting = (all: ReadonlyArray<Grant>) =>
          grantsThatCount(all, { provider, permission, isStrange: before === 'strange' }).join()
        const fits =
          open?.whose === before &&
          counting(open.grants) === counting(grants) &&
          (!isOwn || open.memoryDir === memoryDir)
        const isKept = fits && ((isOwn && open.port === port) || (yield* open.api.isNeeded))
        if (fits && thread.session === open) {
          if (isKept) {
            turn.at = 'connected'
            return open.api
          }
          // The list may be older than that answer.
          yield* patchThread(thread.row.id, NOTHING_LEFT)
        }
        // It keeps what it was given when it started.
        yield* drop(thread, 'The agent had to start anew, which ended')
        // An old session could still write to the same conversation, or be on its way out of it.
        for (const { stopped, thread: owner } of [...sessions])
          if (owner === thread.row.id) yield* orCalledOff(Deferred.await(stopped))
        if (yield* Deferred.isDone(turn.calledOff)) return null
        const account = yield* accounts.find(thread.row.account)
        const sessionScope = yield* roomFor(thread)
        // Somebody else's branch may have been checked out while the last agent ended.
        const whose = moreCareful(before, yield* Effect.provideService(whoseCode(cwd, before), Exec, exec))
        const starting = yield* startAgent(thread, sessionScope, {
          cwd,
          whose,
          grants,
          resume: account.id === providerThreadOf ? providerThreadId : null,
          isFromElsewhere: moves?.isConversationLeft === true,
        }).pipe(
          Effect.onError((cause) => Scope.close(sessionScope, Exit.failCause(cause))),
          Effect.forkChild,
        )
        const api = yield* orCalledOff(Fiber.join(starting))
        if (api === null) {
          // It may take seconds to go, or have got ready just now.
          const end = Effect.andThen(Fiber.interrupt(starting), Scope.close(sessionScope, Exit.void))
          yield* Effect.forkIn(end, scope)
          return null
        }
        thread.session = {
          api,
          scope: sessionScope,
          grants,
          port,
          whose,
          memoryDir,
          projectId,
          inTurn: false,
          wasAlone: false,
        }
        turn.at = 'connected'
        /** Not after the user picked another agent. */
        const isCurrent = () => thread.session?.api === api
        const lose = loseLeft(thread, 'The agent stopped, which ended')

        yield* api.events.pipe(
          Stream.runForEach((event) => (isCurrent() ? onEvent(thread, event) : Effect.void)),
          // The provider is gone: end the turn, and let the next one start a fresh session.
          Effect.catchTag(
            'ProviderError',
            Effect.fnUntraced(function* (error) {
              if (!isCurrent()) return
              // First, so that a queued message gets a new one.
              thread.session = null
              // Before the turn ends, which is what the user is told of.
              yield* lose
              // A message that is still on its way goes to a new one too.
              if (thread.turn?.at === 'starting' || !isActive(stateOf(thread.row.id))) return
              // Without a beginning the message can be sent again, which is better.
              const isUnsent = thread.transcript.items.some(isOnItsWay)
              yield* endTurn(thread, {
                reason: error.message,
                ...(error.isSignedOut && !isUnsent && { obstacle: { _tag: 'SignedOut' } }),
              })
            }),
          ),
          Effect.catchCauseIf(Cause.hasDies, (cause) =>
            isCurrent() && isActive(stateOf(thread.row.id))
              ? giveUp(thread, cause)
              : Effect.logError('stopped listening to an agent', cause),
          ),
          Effect.andThen(
            Effect.suspend(() => {
              if (isCurrent()) thread.session = null
              return Effect.andThen(
                thread.session ? Effect.void : lose,
                Effect.forkIn(Scope.close(sessionScope, Exit.void), scope),
              )
            }),
          ),
          Effect.forkIn(sessionScope),
        )
        return api
      })

      /** Deletes a copy that was made for nothing. */
      const forgetCopy = (thread: Live, copy: string) =>
        Effect.gen(function* () {
          const { account: chosen, providerThreadOf } = thread.row
          const account = yield* accounts.find(ownerOf(providerThreadOf ?? chosen))
          yield* drivers[account.provider].forget?.(copy, yield* accounts.home(account)) ?? Effect.void
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning('a copy of a conversation stays', cause)),
          Effect.forkIn(scope),
        )
      /** Before a message: with the shortened copy once the whole conversation is no longer cheap to read. */
      const goOn = Effect.fnUntraced(function* (thread: Live, text: string) {
        if (thread.shortening) yield* drop(thread, '')
        const { short } = thread.row
        if (short === null) return
        const line = ItemId.make(randomUUID())
        const now = yield* Clock.currentTimeMillis
        const next = isClearing(text) ? null : goOnShort(thread.row, thread.transcript.items, line, now)
        if (next === null) {
          yield* saveRow(thread, { short: null })
          return yield* forgetCopy(thread, short.providerThreadId)
        }
        yield* drop(thread, 'Going on from a summary ended')
        yield* update(thread, next.patch)
        yield* putItem(thread, { id: line, status: 'completed', content: next.notice })
      })

      const shorten = Effect.fn('Threads.shorten')(function* (id: ThreadId) {
        const thread = yield* open(id)
        const { account, moves, projectId, providerThreadId, settings, short, upTo } = thread.row
        const isBusy = isActive(stateOf(id)) || thread.session !== null || thread.shortening !== null
        if (isBusy || held.has(account) || providerThreadId === null || short?.of === providerThreadId) return
        // The whole one has to be found again where the copy was made.
        if (moves?.isConversationLeft) return
        // The next message tells it what it has yet to hear, which the copy wouldn't have.
        if (upTo !== null) return
        const cwd = yield* folderOf({ projectId, threadId: id })
        const whose = yield* Effect.provideService(whoseCode(cwd), Exec, exec)
        const own = yield* roomFor(thread)
        thread.shortening = own
        let copy: string | null = null
        // Once its agent has stopped, which writes to it until then.
        yield* Scope.addFinalizer(
          own,
          Effect.suspend(() => (copy === null ? Effect.void : forgetCopy(thread, copy))),
        )
        const shortening = Effect.gen(function* () {
          // With all that the chat's own agent gets, or Claude would read it anew.
          const api = yield* startAgent(thread, own, {
            ...{ cwd, whose, grants: grantsOf(thread) },
            ...{ resume: providerThreadId, isFromElsewhere: true },
          })
          copy = api.providerThreadId
          yield* api.sendTurn(`/${COMPACT.name}`, settings, [])
          const events = yield* api.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
            Stream.runCollect,
          )
          const made = shortIn(thread.row, events, { cwd, providerThreadId: api.providerThreadId })
          if (made === null) return yield* new ProviderError({ message: 'It has no summary.' })
          yield* Effect.suspend(() => {
            // Another turn may have begun, which the copy doesn't have.
            if (thread.shortening !== own) return Effect.void
            copy = null
            return saveRow(thread, { short: made })
          })
        }).pipe(
          Effect.timeout('10 minutes'),
          Effect.catchCause((cause) => Effect.logWarning('no copy of a chat was shortened', cause)),
        )
        yield* Effect.flatMap(Effect.forkIn(shortening, own), Fiber.await)
        if (thread.shortening === own) yield* drop(thread, '')
      })

      /** Has the agent of a copied thread copy its conversation too. Without one the thread is handed over. */
      const copyConversation = Effect.fnUntraced(function* (thread: Live, cwd: string) {
        const { account: id, copyOf, providerThreadOf } = thread.row
        // It began a conversation of its own when there was no copy, and would go on with that one.
        if (thread.session) return
        if (copyOf === null || providerThreadOf !== null || copyOf.account !== id) return
        const account = yield* accounts.find(id)
        const isElsewhere = copyOf.cwd !== cwd
        if (isElsewhere && account.provider !== 'claude') return
        const home = yield* accounts.home(account)
        const copy = yield* drivers[account.provider].copyUpTo(copyOf, cwd, home).pipe(
          Effect.timeoutOrElse({
            duration: '10 seconds',
            orElse: () => new ProviderError({ message: 'It took too long.' }),
          }),
          Effect.catchCause((cause) => Effect.as(Effect.logWarning('conversation not copied', cause), null)),
        )
        if (copy === null) return
        const { moves } = thread.row
        yield* update(thread, {
          ...{ providerThreadId: copy, providerThreadOf: id },
          ...(isElsewhere && { moves: { ...NO_MOVES, ...moves, isConversationLeft: true } }),
        })
      })

      /** For undo, which is not worth holding up the message for. */
      const saveFiles = (thread: Live, cwd: string, message: ItemId) =>
        saveCheckpoint(cwd, thread.row.id, message).pipe(
          Effect.provideService(Exec, exec),
          Effect.timeoutOrElse({
            duration: undoPatience,
            orElse: () => new Rejected({ message: 'saving the files took too long' }),
          }),
          Effect.map((over) =>
            over.length === 0
              ? null
              : `New files add up to over 100 MB, so undo leaves out the largest: ${Transcript.nameSome(over)}. Ignore them in git if they don’t belong in it.`,
          ),
          Effect.catchCause((cause) => {
            const said = Cause.prettyErrors(cause)[0]?.message.split('\n') ?? []
            // Git warns about other files before it says what is wrong.
            const why = said.find((line) => !line.startsWith('warning: '))?.replace(/^(?:error|fatal): /, '') ?? ''
            return Effect.as(Effect.logWarning('no checkpoint', cause), `No undo for this message: ${why}`)
          }),
          Effect.flatMap((lacks) => {
            const isTold = thread.undoLacks === lacks
            thread.undoLacks = lacks
            return lacks === null || isTold ? Effect.void : addItem(thread, { _tag: 'Notice', text: lacks })
          }),
        )

      /** Whether the app does what `/clear` says. Claude does it itself, and a skill of that name wins. */
      const clears = Effect.fnUntraced(function* ({ row }: Live, text: string, cwd: string) {
        if (!isClearing(text) || row.provider === 'claude') return false
        const home = yield* accounts.home(yield* accounts.find(row.account))
        return yield* drivers[row.provider].skills(cwd, home).pipe(
          Effect.map((skills) => !skills.some(({ name }) => name === CLEAR.name)),
          Effect.orElseSucceed(() => true),
        )
      })
      /** The next message begins a new conversation, and no agent goes back to one from before. */
      const clear = Effect.fnUntraced(function* (thread: Live, { images, text }: Message, turn: Turn, cwd: string) {
        if (text.trim() !== '/clear' || images.length > 0)
          return yield* new Rejected({ message: 'Send /clear by itself.' })
        const message = thread.transcript.items.findLast(({ content }) => content._tag === 'UserMessage')
        if (message) yield* saveFiles(thread, cwd, message.id)
        if (thread.turn !== turn) return
        if (thread.stopRequested && thread.steering.size === 0) return yield* endTurn(thread, null)
        yield* drop(thread, '/clear ended')
        yield* update(thread, { ...ELSEWHERE, sharedSeen: null, copyOf: null })
        if (message) yield* putItem(thread, { ...message, status: 'completed' })
        yield* addItem(thread, { _tag: 'Notice', text: Transcript.clearedBy(thread.row.provider) })
        yield* endTurn(thread, null)
      })

      const startTurn = Effect.fnUntraced(
        function* (thread: Live, sent: Message, turn: Turn, by: Unattended | undefined) {
          const cwd = yield* folderOf({ projectId: thread.row.projectId, threadId: thread.row.id })
          if (yield* clears(thread, sent.text, cwd)) return yield* clear(thread, sent, turn, cwd)
          const { images: added, text } = sent
          yield* goOn(thread, sent.text)
          const { copyOf, providerThreadOf: before } = thread.row
          const taken = takeUp(thread.row, thread.transcript.items)
          if (taken) yield* update(thread, taken)
          yield* copyConversation(thread, cwd)
          const { row } = thread
          const isNew = !thread.session && (row.providerThreadId === null || row.providerThreadOf !== row.account)
          const whose = yield* Effect.provideService(whoseCode(cwd, thread.session?.whose), Exec, exec)
          // It is `Starting` by now, so no other switch begins before it ends.
          yield* switching.withPermit(Effect.void)
          // Before the agent can read it: what changes in between is then told next time, rather than never.
          const {
            dir: memoryDir,
            news,
            seen: now,
          } = yield* memory.check(
            cwd,
            isNew ? null : row.sharedSeen,
            thread.transcript.items[0]?.at ?? null,
            whose !== 'own',
          )
          const former = thread.session?.api
          const session = yield* connect(thread, turn, whose, memoryDir).pipe(
            Effect.catchTag('ProviderError', (error) => {
              if (!error.isLost) return Effect.fail(error)
              // A new one, which is told what was said.
              return Effect.andThen(
                update(thread, { providerThreadOf: formerly(row.account), providerThreadId: null, upTo: null }),
                connect(thread, turn, whose, memoryDir),
              )
            }),
          )
          if (session === null) {
            if (thread.turn !== turn) return
            // Also when another message came since, which goes next: this one never went.
            thread.stopped = true
            return yield* endTurn(thread, null)
          }
          const isFresh = session !== former
          const seen = isFresh ? asFilesAtFirst(now, now) : now
          // At once, as the agent may start over during this very turn.
          if (isFresh && row.sharedSeen !== null)
            yield* saveRow(thread, { sharedSeen: asFilesAtFirst(row.sharedSeen, now) })
          const seenBefore = thread.row.sharedSeen
          // Stopped for another message, it still goes: the agent has to know what came before that one.
          const isCalledOff = () => thread.stopRequested && thread.steering.size === 0
          if (thread.turn !== turn) return
          if (isCalledOff()) return yield* endTurn(thread, null)
          const { providerThreadId, providerThreadOf, settings, upTo } = thread.row
          const account = yield* accounts.find(thread.row.account)
          const goesOn = providerThreadId !== null && account.id === providerThreadOf
          const isBack = goesOn && upTo !== null
          // What Claude left running stopped with it, and it only says so in its own conversation. In a fork, the chat
          // that it was copied from may still run it.
          if (isFresh && (isBack || (!goesOn && providerThreadOf !== null)))
            for (const item of thread.transcript.items)
              if (
                item.status === 'completed' &&
                item.content._tag === 'Command' &&
                item.content.output.endsWith(Transcript.STARTED)
              )
                yield* putItem(thread, { ...item, status: 'interrupted' })
          const all = yield* accounts.all
          const earlier = before === null ? copyOf?.account : ownerOf(before)
          const from = all.find(({ id }) => id === earlier)
          // A copied conversation has all that was copied.
          const known = upTo ?? lastKnown(thread.transcript.items)
          const joined = {
            from: from?.provider ?? null,
            to: account.provider,
            account: account.id,
            since: goesOn ? known : null,
          }
          const unknown = isBack ? Transcript.itemsAfter(thread.transcript.items, upTo) : thread.transcript.items
          const shown =
            goesOn && !isBack
              ? []
              : Transcript.imagesToHandOver(unknown, joined).filter(({ image }) => !added.includes(image))
          // Many a local model can't take any, and would refuse the message.
          const usable = shown.flatMap(({ image, isTold }) =>
            isTold && account.provider !== 'local' && existsSync(images.pathOf(row.id, image)) ? [image] : [],
          )
          const attached = usable.slice(Math.max(0, usable.length + added.length - MOST_HANDED_OVER))
          const history = goesOn && !isBack ? null : Transcript.handOver(unknown, joined, [...attached, ...added])
          const label = accountLabel(account, all)
          if (history !== null) {
            const how = isBack
              ? Transcript.GOES_ON
              : providerThreadOf !== null && ownerOf(providerThreadOf) === account.id
                ? Transcript.STARTS_ANEW
                : Transcript.TAKES_OVER
            yield* addItem(thread, { _tag: 'Notice', text: `${label} ${how}`, joined })
            if (history.leftOut) yield* addItem(thread, { _tag: 'Notice', text: history.leftOut })
            const left = shown.length - attached.length
            if (left > 0) yield* addItem(thread, { _tag: 'Notice', text: `It doesn’t get ${left} of the images.` })
          }
          // The chat says that another one came, but that has done nothing.
          else if (goesOn && Transcript.isAnotherLast(unknown, account.provider, account.id))
            yield* addItem(thread, { _tag: 'Notice', text: `${label} goes on.`, joined })
          // The one before did nothing that could be handed over.
          else if (!goesOn && before !== null && ownerOf(before) !== account.id)
            yield* addItem(thread, { _tag: 'Notice', text: `${label} takes over.`, joined })
          const message = thread.transcript.items.findLast(({ content }) => content._tag === 'UserMessage')
          if (message) yield* saveFiles(thread, cwd, message.id)
          // The agent died meanwhile, which has ended the turn.
          if (thread.turn !== turn) return
          if (isCalledOff()) return yield* endTurn(thread, null)
          const missed = history === null && message ? missedBefore(unknown, message, !goesOn || isBack) : null
          const isCopy = (before === null || copyOf !== null) && (history !== null || goesOn)
          const isOfThen = isCopy
            ? yield* isWhereItBegan(cwd, row.id).pipe(
                Effect.provideService(Exec, exec),
                Effect.orElseSucceed(() => false),
              )
            : false
          const told = [
            history?.text ?? null,
            isCopy ? (isOfThen ? FILES_OF_THEN : FILES_AS_NOW) : null,
            ...(missed?.texts ?? []),
            message ? overBefore(thread.transcript.items, message) : null,
            isNew ? null : news,
            turn.asksUntil ? ASK_FIRST : null,
            turn.worksApart !== undefined && isAlone(thread) ? NOBODY_THERE : null,
            turn.worksApart && isAlone(thread) && (yield* Effect.provideService(findRoot(cwd), Exec, exec)) !== null
              ? WORK_APART
              : null,
          ].filter((text) => text !== null)
          const files = [...new Set([...attached, ...(missed?.images ?? []), ...added])].map((image) =>
            images.pathOf(row.id, image),
          )
          turn.at = 'sent'
          const isOwn = by === undefined && !sent.ran
          const { planning } = thread.row
          const wasAlone = isAlone(thread)
          if (thread.session) thread.session.wasAlone = wasAlone
          yield* session.sendTurn(text, settings, told, files, planning, message?.id, isOwn, wasAlone)
          // The agent may have started over meanwhile, and forgotten what came before this.
          if (thread.row.sharedSeen === seenBefore) yield* saveRow(thread, { sharedSeen: seen })
          if (thread.turn !== turn) return
          // It may read the message in the turn that it is in, and then doesn't say that another one begins.
          if (thread.session?.inTurn) yield* markReceived(thread)
          if (thread.stopRequested) yield* session.interrupt
          // From here on Stop goes straight to the session, even if `TurnStarted` is still on its way.
          else if (stateOf(thread.row.id)._tag === 'Starting') yield* refreshRunning(thread)
        },
        (effect, thread, _, turn) =>
          Effect.catchCause(effect, (cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.andThen(
                  Effect.logError('turn failed to start', cause),
                  Effect.suspend(() =>
                    // The event stream may have reported the same failure already, and the next turn begun.
                    thread.turn !== turn
                      ? Effect.void
                      : Effect.andThen(
                          // The agent may have the message by now.
                          Cause.hasDies(cause) ? drop(thread, FAILED_TO_SAVE) : Effect.void,
                          endTurn(thread, { reason: whyFailed(cause) }),
                        ),
                  ),
                ),
          ),
      )

      const markUnread = Effect.fnUntraced(function* (id: ThreadId) {
        yield* noteMissed(yield* open(id))
      })

      const settle = Effect.fn('Threads.settle')(function* (id: ThreadId, stopped = false) {
        const thread = live.get(id)
        const state = stateOf(id)
        if (state._tag === 'Failed' && state.triesAgain) {
          const { triesAgain: _, ...failed } = state
          return yield* setState(id, failed)
        }
        if (!thread || !isChecking(state)) return
        const unread = isMissed(thread) ? Date.now() : isSetUnread(thread.row) ? thread.row.unread : null
        if (stopped) seen.delete(id)
        // What a change ended during the check may keep it from going on.
        yield* patchThread(id, { unread, state: stateAtStart(thread.row, thread.transcript.items) })
        yield* Effect.ignoreCause(saveRow(thread, { unread }), { log: 'Error' })
      })

      /** Keeps everything else from starting a turn, or says why there can't be one now. */
      const claimTurn = Effect.fnUntraced(function* (thread: Live) {
        const { id, projectId } = thread.row
        const folder = preparing.get(id)
        if (folder) yield* Deferred.await(folder.ready)
        yield* folderOf({ projectId, threadId: id })
        yield* accounts.find(thread.row.account)
        if (held.has(thread.row.account)) return yield* inSettings
        if (thread.row.worktree && leaving.has(thread.row.worktree.path)) return yield* beingRemoved
        if (!(yield* claim(id))) return yield* new Rejected({ message: 'This chat is still working.' })
      })

      /** For a thread that is `Starting`. */
      /** For the agent, which may be asked what a run took. After the start, so that its own agent can tell. */
      const noteRun = (thread: Live, at: number) =>
        Effect.gen(function* () {
          // One that never started took nothing, and reading may have to start an agent.
          if (!thread.session) return
          const { limits } = yield* Effect.timeout(usageOf(thread.row.account, thread), '10 seconds')
          yield* store.noteRun(thread.row.id, at, limits)
        }).pipe(
          Effect.catchCause((cause) => Effect.logDebug('nobody knows how full the plan was when a run began', cause)),
        )

      const beginTurn = Effect.fnUntraced(function* (
        thread: Live,
        message: Message,
        by?: Unattended,
        isAttended = by === undefined,
        since?: number,
        /** What is queued goes on after it, also when the user isn't sending it. */
        isBefore = false,
        /** Null when the user is there. How a command of theirs ended doesn't say so. */
        nobody: Alone | null | 'asBefore' = by === undefined && !message.ran ? null : 'asBefore',
      ) {
        const { images, list, ran, text, upTo } = message
        const asksFirst = message.leaves === true && thread.row.provider === 'claude'
        const asksUntil = asksFirst ? (yield* Clock.currentTimeMillis) + ALONE : null
        const turn: Turn = {
          at: 'starting',
          calledOff: yield* Deferred.make<void>(),
          asksUntil,
          ...(nobody !== 'asBefore' && nobody),
        }
        thread.turn = turn
        thread.held = !isAttended && !isBefore && besideSignIn(thread.row.queue).length > 0
        thread.stopRequested = thread.stopped = false
        thread.wokenAt = null
        thread.lostTimer = false
        if (isAttended) yield* setHalted(thread.row.id, false)
        if (nobody !== 'asBefore') yield* setAlone(thread.row.id, nobody !== null)
        thread.steering.clear()
        thread.startedAt = Date.now()
        const { title: before, worked } = thread.row
        const title =
          before === NEW_THREAD || before === NEW_REVIEW ? titleFrom(ran?.command ?? text) || before : before
        // One that a crash cut off has no end, only what it did last.
        const ended = worked?.to ?? thread.transcript.items.at(-1)?.at ?? 0
        const from = worked && since !== undefined && ended >= since ? worked.from : yield* Clock.currentTimeMillis
        yield* update(thread, { title, archived: false, unread: null, worked: { from, to: null } })
        const id = ItemId.make(randomUUID())
        const isIdle = thread.workingSince === null
        thread.workingSince ??= id
        if (isIdle) yield* noteWorking
        const content = {
          _tag: 'UserMessage',
          text,
          ...(images.length > 0 && { images }),
          ...(by && by !== 'later' && { by }),
          ...(upTo !== undefined && { upTo }),
          ...(ran && { ran }),
          ...(list && { list }),
        } as const
        // Until the agent has begun with it. One that never gets it is told with the next.
        yield* putItem(thread, { id, status: 'running', content })
        // The thread goes on now, so nothing has to do that later. What a sign-in kept from it is still to be done, unless
        // the user is back.
        const now = yield* Clock.currentTimeMillis
        const queue = thread.row.queue.filter(
          ({ at, missed, signIn }) =>
            at === undefined || (signIn !== undefined && nobody !== null && !missed && now - at <= LATE),
        )
        if (queue.length < thread.row.queue.length) yield* update(thread, { queue })
        const starting = startTurn(thread, message, turn, by)
        // To go on, also on the user's click, belongs to the run that was stopped.
        const isRun = by === undefined && !ran && !isGoingOn(message) && thread.row.provider !== 'local'
        if (isRun) yield* store.beginRun(thread.row.id, { account: thread.row.account, at: now })
        yield* Effect.forkIn(isRun ? Effect.andThen(starting, noteRun(thread, now)) : starting, thread.scope)
      })
      const beginQueued = (
        thread: Live,
        message: QueuedMessage,
        by?: QueuedMessage['by'],
        isBefore = false,
      ): Effect.Effect<void> =>
        // Taken from the queue last, so that a quit in between never loses it.
        Effect.andThen(
          // One with a time goes on with what a limit stopped, so the wait counts too.
          // The user said so before, and may be gone by now. After a sign-in only a click says that they are back.
          message.at === undefined || message.signIn !== undefined
            ? beginTurn(thread, message, by, undefined, undefined, isBefore)
            : beginTurn(thread, message, by, true, 0, false, 'asBefore'),
          Effect.suspend(() => update(thread, { queue: thread.row.queue.filter(({ id }) => id !== message.id) })),
          // Nor sends it twice: both or neither.
        ).pipe(Effect.uninterruptible)

      /** The first queued message, to an agent that is idle. `isPast`: never the line that waits for a sign-in. */
      const sendFirst = Effect.fnUntraced(function* (thread: Live, by?: QueuedMessage['by'], isPast = false) {
        const isBefore = queuesForCheck(stateOf(thread.row.id))
        yield* claimTurn(thread)
        const { queue } = thread.row
        const next = by === 'signIn' ? queue[0] : isPast ? besideSignIn(queue)[0] : firstToSend(queue)
        yield* next
          ? orGiveUp(thread, beginQueued(thread, next, by, isBefore))
          : setState(thread.row.id, idleOf(thread.row))
      })

      const stopTurn = Effect.fnUntraced(function* (thread: Live) {
        if (stateOf(thread.row.id)._tag === 'Starting') {
          thread.stopRequested = true
          // Stopped for another message, it still goes.
          if (thread.turn && thread.steering.size === 0) yield* Deferred.succeed(thread.turn.calledOff, undefined)
          return
        }
        if (!thread.session) return
        yield* thread.session.api.interrupt.pipe(Effect.mapError((e) => new Rejected({ message: e.message })))
      })

      /** Stops the turn for the first message that it can't get as it goes. */
      const makeRoom = (thread: Live) =>
        // It is queued, so if the agent can't be stopped it goes when the turn ends.
        thread.steering.size - thread.handed.size === 1 ? Effect.ignore(stopTurn(thread)) : Effect.void

      /** Gives the turn a queued message as it goes, or else stops it for that, if it `mayStop`. */
      const steer = Effect.fnUntraced(function* (
        thread: Live,
        session: Session,
        message: QueuedMessage,
        mayStop: boolean,
      ) {
        const { id, text } = message
        thread.handed.add(id)
        yield* tellHanded(thread)
        yield* tellAsks(thread)
        const files = message.images.map((image) => images.pathOf(thread.row.id, image))
        yield* session.steer(id, text, files).pipe(
          Effect.catch(() =>
            // Unless the turn has ended since.
            Effect.suspend(() =>
              thread.handed.delete(id)
                ? Effect.andThen(
                    Effect.andThen(tellHanded(thread), tellAsks(thread)),
                    mayStop
                      ? makeRoom(thread)
                      : Effect.sync(() => {
                          thread.steering.delete(id)
                          thread.urgent.delete(id)
                        }),
                  )
                : Effect.void,
            ),
          ),
        )
      })

      /** Changes an idle thread, in one step, so that no turn can start halfway through. */
      const change = (
        thread: Live,
        patch: Partial<
          Pick<
            ThreadRow,
            | 'provider'
            | 'account'
            | 'settings'
            | 'permission'
            | 'planning'
            | 'worktree'
            | 'moves'
            | 'providerThreadId'
            | 'context'
            | 'upTo'
            | 'away'
            | 'short'
            | 'wholes'
          >
        >,
      ) =>
        Effect.gen(function* () {
          if (isActive(stateOf(thread.row.id))) return yield* new Rejected({ message: 'This chat is still working.' })
          const old = thread.row
          // Another model has room for more or less. For another account, the old one's stays, in case the user goes back.
          const resized =
            patch.account === old.account && patch.settings !== undefined && patch.settings.model !== old.settings.model
          const changes = { ...patch, ...(resized && { context: null }) }
          // The choice counts from this line on, so the row below is already the new one.
          const save = update(thread, changes, choose)
          // A session keeps the account, the permission and the folder it was started with.
          const changed =
            (thread.row.account !== old.account && 'agent') ||
            (thread.row.permission !== old.permission && 'permission') ||
            (thread.row.worktree !== old.worktree && 'folder')
          if (changed) yield* drop(thread, `Changing the ${changed} ended`)
          yield* save
        })

      /** Goes before the deletion, or a quit in between would leave the checkpoints for good. */
      const forget = (folder: string, ids: ReadonlyArray<ThreadId>) =>
        Effect.suspend(() => {
          forgotten = [...forgotten, ...ids.map((id) => [id, folder] as const)]
          return saveForgotten
        })
      /** Lets git clean up after deleted threads. Those of a folder that is away wait for the next start. */
      const sweep = Effect.fnUntraced(
        function* (folder: string) {
          const listed = forgotten.flatMap(([id, path]) => (path === folder ? [id] : []))
          // The deletion may not have come to pass.
          const ids = yield* Effect.filter(listed, (id) => Effect.map(store.thread(id), (row) => row === undefined))
          if (ids.length === 0) return
          yield* forgetCheckpoints(folder, ids)
          forgotten = forgotten.filter(([id, path]) => path !== folder || !ids.includes(id))
          yield* saveForgotten
        },
        sweeping.withPermit,
        Effect.provideService(Exec, exec),
        Effect.catchCause((cause) => Effect.logWarning('checkpoints stay', cause)),
      )
      /** The folders of other projects that a thread was in, which have its checkpoints too. */
      const leftBy = (id: ThreadId) => Effect.map(store.thread(id), (row) => row?.moves?.left ?? [])
      // Not while the app starts.
      yield* Effect.forkIn(
        Effect.delay(Effect.forEach(new Set(forgotten.map(([, folder]) => folder)), sweep), '2 seconds'),
        scope,
      )

      const waitUntilFree = Effect.fnUntraced(function* (account: AccountId) {
        for (let over = held.get(account); over; over = held.get(account)) yield* Deferred.await(over)
      })

      /** Keeps threads off an account while the scope is open. */
      const hold = Effect.fnUntraced(function* (id: AccountId, how: string) {
        const over = yield* Deferred.make<void>()
        yield* Effect.acquireRelease(
          Effect.suspend(() => {
            if (held.has(id)) return inSettings
            const { threads } = SubscriptionRef.getUnsafe(workspace)
            if (threads.some((thread) => thread.account === id && isActive(thread.state)))
              return new Rejected({ message: 'A chat is still working on this account.' })
            held.set(id, over)
            return Effect.void
          }),
          () =>
            Effect.suspend(() => {
              held.delete(id)
              return Deferred.succeed(over, undefined)
            }),
        )
        for (const thread of live.values()) if (thread.row.account === id) yield* drop(thread, how)
        for (const { account, stopped } of [...sessions]) if (account === id) yield* Deferred.await(stopped)
      })

      const disown = Effect.fnUntraced(function* (id: AccountId) {
        yield* store.disown(id)
        const gone = { providerThreadId: null, providerThreadOf: formerly(id), upTo: null }
        const without = <A>({ [id]: _, ...others }: Readonly<Record<AccountId, A>>) => others
        for (const thread of live.values()) {
          const { away, copyOf, providerThreadOf, short, wholes } = thread.row
          thread.row = {
            ...thread.row,
            ...(providerThreadOf === id && gone),
            ...(copyOf?.account === id && providerThreadOf === null && { copyOf: null }),
            away: without(away),
            short: providerThreadOf === id ? null : short,
            wholes: wholes.filter(({ account }) => account !== id),
          }
        }
        yield* SubscriptionRef.update(workspace, (w) => ({
          ...w,
          threads: w.threads.map((t) => ({
            ...t,
            ...(t.providerThreadOf === id && { providerThreadOf: formerly(id) }),
            away: without(t.away),
            wholes: (t.wholes ?? []).filter(({ account }) => account !== id),
          })),
        }))
      }, opening.withPermit)

      const sendTurn = Effect.fn('Threads.sendTurn')(function* (
        id: ThreadId,
        text: string,
        images: ReadonlyArray<ImageId> = [],
        by?: Unattended,
        upTo?: Message['upTo'],
        since?: number,
        nobody?: Alone,
      ) {
        yield* sendMessage(id, { text, images, ...(upTo !== undefined && { upTo }) }, by, since, nobody)
      })
      /** Whoever writes on has seen that the chat moved, and stays. */
      const noteWritten = (thread: Live, { ran }: Message) => {
        const line = thread.row.moves?.line
        return line?._tag === 'Moved' && !line.waits && !ran ? patchMoves(thread, { line: null }) : Effect.void
      }
      const sendMessage = Effect.fnUntraced(function* (
        id: ThreadId,
        message: Message,
        by?: Unattended,
        since?: number,
        nobody?: Alone,
      ) {
        if (isEmpty(message)) return yield* nothingToSend
        const thread = yield* open(id)
        const before = stateOf(id)
        yield* claimTurn(thread)
        if (by === undefined) yield* noteWritten(thread, message)
        // The state is about to say otherwise.
        if (by !== undefined && before._tag === 'Failed') yield* setHalted(id, true)
        yield* orGiveUp(thread, beginTurn(thread, message, by, undefined, since, queuesForCheck(before), nobody))
      })

      const queueMessage = Effect.fn('Threads.queueMessage')(function* (
        id: ThreadId,
        message: Message,
        /** `waits`: until the user sends it, or something else. */
        when: 'afterTurn' | 'join' | 'now' | 'waits',
      ) {
        const thread = yield* open(id)
        const making = preparing.has(id)
        const isForCheck = when !== 'now' && queuesForCheck(stateOf(id))
        if (when !== 'waits' && !isActive(stateOf(id)) && !making && !isForCheck) return yield* sendMessage(id, message)
        if (isEmpty(message)) return yield* nothingToSend
        yield* noteWritten(thread, message)
        const { queue } = thread.row
        thread.held = when === 'waits' && (thread.held || queue.length === 0)
        const next = queue.findLastIndex(({ id }) => thread.urgent.has(id)) + 1
        // Not past a question or a plan that is being made: what the user says now takes their place.
        const canJoin =
          stateOf(id)._tag === 'Running' &&
          !thread.stopped &&
          !thread.row.planning &&
          // It would be held to what it may do alone.
          !thread.session?.wasAlone &&
          // Only a message that begins a turn can tell of that, also of files that are still being put back.
          !thread.restoring &&
          !hasMissed(thread.transcript.items) &&
          !(thread.turn?.woken && thread.row.upTo !== null) &&
          // Nor past one that waits.
          queue.slice(0, next).every(({ id }) => thread.handed.has(id))
        const goesNow = when === 'now' || (when === 'join' && canJoin)
        const queued = { id: QueuedId.make(randomUUID()), ...seenIn(thread.transcript.items), ...message }
        if (goesNow) thread.urgent.add(queued.id)
        yield* update(thread, { queue: queue.toSpliced(goesNow ? next : queue.length, 0, queued) }, choose)
        if (!goesNow || making) return
        // The turn ended meanwhile, and the next began with it.
        if (!thread.row.queue.some(({ id }) => id === queued.id)) return
        thread.stopped = false
        thread.steering.add(queued.id)
        yield* canJoin && thread.session ? steer(thread, thread.session.api, queued, when === 'now') : makeRoom(thread)
      })

      const sendLines = Effect.fn('Threads.sendLines')(function* (id: ThreadId, message: Message) {
        const lines = linesIn(message.text)
        if (lines === null) return yield* queueMessage(id, message, 'afterTurn')
        const thread = yield* open(id)
        const list = randomUUID()
        const queued = lines.map(({ line, text }, at) => ({
          ...{ id: QueuedId.make(randomUUID()), ...seenIn(thread.transcript.items), ...message, text },
          list: { id: list, at, line },
        }))
        const [first] = queued
        if (first === undefined || isActive(stateOf(id)) || preparing.has(id) || queuesForCheck(stateOf(id))) {
          yield* noteWritten(thread, message)
          thread.held = false
          return yield* update(thread, { queue: [...thread.row.queue, ...queued] }, choose)
        }
        yield* claimTurn(thread)
        yield* noteWritten(thread, message)
        yield* orGiveUp(
          thread,
          Effect.andThen(update(thread, { queue: [...queued, ...thread.row.queue] }), beginQueued(thread, first)),
        )
      })

      const tellRan = Effect.fn('Threads.tellRan')(function* (id: ThreadId, message: Message, haltsBefore: number) {
        const { row } = yield* open(id)
        const wait = queueMessage(id, message, 'waits')
        const now = yield* Clock.currentTimeMillis
        // Sent before the account’s limit is over it would fail too, and take the place of what goes then.
        const isLimited = row.providerThreadOf === row.account && row.queue.some(({ at = 0 }) => at > now)
        if (row.archived || isLimited || (halted.has(id) && haltsOf(id) !== haltsBefore)) return yield* wait
        // What keeps it from going now, such as a sign-in, mustn't lose it.
        yield* Effect.catch(queueMessage(id, message, 'afterTurn'), () => wait)
      })

      const respond = Effect.fn('Threads.respond')(function* (id: ThreadId, approvalId: ApprovalId, answer: Answer) {
        const thread = yield* open(id)
        const approval = thread.transcript.approvals.find((approval) => approval.id === approvalId)
        if (!thread.session || !approval)
          return yield* new Rejected({ message: 'This request is no longer waiting for an answer.' })
        if (isWords(answer)) {
          if (approval._tag !== 'Questions' || thread.row.provider !== 'claude')
            return yield* new Rejected({ message: 'This request can’t be answered in the message box.' })
          // The user is there.
          if (thread.turn) thread.turn.asksUntil = null
        }
        if (isRewritten(answer) && !(approval._tag === 'Action' && approval.message?.canChange))
          return yield* new Rejected({ message: 'This can’t be sent with another text.' })
        const asked = thread.asking.get(approvalId)
        const now = yield* Clock.currentTimeMillis
        const state = stateOf(id)
        // Codex takes no reason, so it gets that as a message.
        const message = isRefusal(answer) && !asked && thread.row.provider !== 'claude' ? answer.because : null
        // Behind another card the user wasn't told of it, so it has a moment of its own.
        const isInFront = state._tag === 'AwaitingApproval' && state.approvalId === approvalId
        const said =
          approval._tag === 'Questions'
            ? answer === 'unanswered'
              ? openItem(approval, isInFront ? state.since : (approval.clock?.at ?? now + AWAY) - AWAY, now)
              : answeredItem(approval, answer)
            : isRefusal(answer) && message === null
              ? refusedItem(approval, answer)
              : null
        if (said) {
          const item = { at: now, ...said }
          // Before it is shown: when it can't be saved, the agent doesn't get it either.
          yield* store.saveItems(id, [item])
          // Before the agent gets it, or what that does with the answers could come first.
          yield* emit(thread, { _tag: 'ItemUpserted', item })
        }
        const inProject = answer === 'acceptInProject'
        if (inProject && approval._tag === 'Action')
          yield* setAllowed(thread.row.projectId, (allowed) =>
            [...new Set([...allowed, ...(approval.rules ?? [])])].sort(),
          )
        thread.asking.delete(approvalId)
        yield* asked
          ? Deferred.succeed(asked, answer)
          : thread.session.api
              .respond(approvalId, inProject ? 'accept' : message === null ? answer : 'decline')
              .pipe(Effect.mapError((e) => new Rejected({ message: e.message })))
        yield* onEvent(thread, { _tag: 'ApprovalResolved', id: approvalId })
        if (message === null) return
        const { items } = thread.transcript
        // The request hid the questions, so this answers none of them.
        const [asking] = askingIn(items, waitingOf(thread))
        const upTo = asking && (items[items.indexOf(asking) - 1]?.id ?? null)
        yield* queueMessage(id, { text: message, images: [], ...(upTo !== undefined && { upTo }) }, 'now')
      })

      const stay = Effect.fnUntraced(function* (id: ThreadId, approvalId: ApprovalId) {
        const thread = yield* open(id)
        const approval = thread.transcript.approvals.find((it) => it.id === approvalId)
        if (approval?._tag !== 'Questions' || approval.clock === undefined) return
        const { clock: _, ...rest } = approval
        yield* emit(thread, { _tag: 'ApprovalChanged', approval: rest })
      })
      /** Has the agent go on when nobody touches its questions. The Mac stays awake for that, or no work would be done. */
      const endUntouched = (
        thread: Live,
        approvalId: ApprovalId,
        ms: number,
        does: 'skip' | 'goOn',
      ): Effect.Effect<void> => {
        const isUntouched = () =>
          thread.transcript.approvals.some((it) => it.id === approvalId && it._tag === 'Questions' && it.clock)
        return within(Effect.sleep('1 second').pipe(Effect.repeat({ while: isUntouched })), ms, () =>
          Effect.ignore(respond(thread.row.id, approvalId, does === 'skip' ? 'decline' : 'unanswered')),
        ).pipe(underway)
      }

      /** The thread that a new one follows. */
      const exampleFor = Effect.fnUntraced(function* (projectId: ProjectId, like?: ThreadId) {
        const known = new Set((yield* accounts.all).map((account) => account.id))
        // An agent that was only asked something, or a schedule, says nothing about what the user works with.
        const asides = yield* store.asides
        const withAccount = SubscriptionRef.getUnsafe(workspace).threads.filter(({ account }) => known.has(account))
        const usable = withAccount.filter(({ id }) => !asides.includes(id))
        return (
          withAccount.find(({ id }) => id === like) ??
          usable.find((thread) => thread.projectId === projectId) ??
          usable[0]
        )
      })

      return Threads.of({
        workspace: Stream.zipLatestWith(accounts.changes, SubscriptionRef.changes(workspace), (accounts, rest) => ({
          accounts,
          ...rest,
        })),

        addProject,

        createThread: Effect.fn('Threads.createThread')(function* (
          projectId,
          { aside, like, reviewOf = null, worktree = null } = {},
        ) {
          yield* findProject(projectId)
          const example = yield* exampleFor(projectId, like)
          const { id: account, provider } = yield* accounts.find(example?.account ?? AccountId.make('claude'))
          // What costs extra is chosen for each thread.
          const settings = example ? withoutExtras(example.settings) : UNSET
          // Nor may a new thread do anything before the user says so.
          const permission = !aside && example && example.permission !== 'full' ? example.permission : 'ask'
          const row = {
            id: ThreadId.make(randomUUID()),
            projectId,
            provider,
            account,
            providerThreadOf: null,
            settings,
            permission,
            planning: false,
            context: null,
            worktree,
            queue: [],
            title: aside ? NEW_REVIEW : NEW_THREAD,
            pinned: false,
            archived: false,
            unread: null,
            unreadFrom: null,
            worked: null,
            away: {},
            reviewOf,
          }
          yield* store.saveThread({
            ...row,
            providerThreadId: null,
            sharedSeen: null,
            upTo: null,
            copyOf: null,
            short: null,
            wholes: [],
            asks: null,
            moves: null,
            isReview: aside === 'review',
          })
          if (aside) yield* store.setAside(row.id)
          const thread: Thread = {
            ...row,
            ...ofMoves(null),
            state: { _tag: 'Idle' },
            ...NOTHING_LEFT,
            handed: [],
            guess: null,
          }
          yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: [thread, ...w.threads] }))
          return thread
        }, projects.withPermit),

        settingsFor: Effect.fn('Threads.settingsFor')(function* (projectId, account) {
          const example = yield* exampleFor(projectId)
          return example?.account === account ? withoutExtras(example.settings) : UNSET
        }),

        previewRestore: Effect.fn('Threads.previewRestore')(function* (id, message) {
          const { row, transcript } = yield* open(id)
          const cwd = yield* folderOf({ projectId: row.projectId, threadId: id })
          const preview = yield* previewRestore(cwd, id, message).pipe(Effect.provideService(Exec, exec))
          return { ...preview, elsewhere: yield* elsewhereSince(transcript.items, message, cwd) }
        }),

        restoreFiles: Effect.fn('Threads.restoreFiles')(function* (id, message, shown) {
          const thread = yield* open(id)
          const item = thread.transcript.items.find((item) => item.id === message)
          if (!item || !['UserMessage', 'ThrownAway', 'FilesRestored', 'Merged'].includes(item.content._tag))
            return yield* gone
          const lookBeside = Effect.gen(function* () {
            const cwd = yield* folderOf({ projectId: thread.row.projectId, threadId: id })
            // All of the repo is put back, also what is outside of this folder.
            const active = SubscriptionRef.getUnsafe(workspace).threads.filter(
              (other) => other.id !== id && isActive(other.state),
            )
            const other = yield* findBeside(cwd, active)
            if (other)
              return yield* new Rejected({ message: `Wait until “${other.title}” is done: it works in this folder.` })
            return cwd
          })
          const before = stateOf(id)
          // Its check ends once the chat is taken, and wouldn't start again after a refusal.
          if (
            isChecking(before) ||
            thread.transcript.items.some(({ content, status }) => content._tag === 'Check' && status === 'running')
          ) {
            const cwd = yield* lookBeside
            const { changes } = yield* previewRestore(cwd, id, message).pipe(Effect.provideService(Exec, exec))
            yield* refuseOthers(changes, shown)
          }
          // Before anything else that takes time, or what is sent meanwhile would go to an agent that still sees the old files.
          if (!(yield* claim(id, RESTORING))) return yield* new Rejected({ message: 'This chat is still working.' })
          // Its check has ended with this, so nothing else would settle it.
          const putBack = Effect.suspend(() => {
            // It may have been put away or brought back meanwhile, which a question has to know.
            const restoring = thread.restoring && restingAs(thread.restoring, thread.row)
            thread.restoring = null
            // The agent may have woken, and then the state is that turn's.
            return restoring && isRestoring(stateOf(id))
              ? Effect.andThen(setState(id, restoring), settle(id))
              : Effect.void
          })
          thread.restoring = before
          thread.stopRequested = thread.stopped = false
          const waiting = new Set(thread.row.queue.map(({ id }) => id))
          const undo = ItemId.make(randomUUID())
          const to =
            item.content._tag === 'UserMessage'
              ? firstLine(item.content.text.replace(SET_BY_AGENT, '')) || NEW_THREAD
              : item.content._tag === 'Merged'
                ? `Merged from the fork with ${item.content.with}`
                : item.content._tag === 'ThrownAway'
                  ? item.content.command
                  : null
          const isPart =
            item.content._tag === 'ThrownAway' || (item.content._tag === 'FilesRestored' && item.content.thrownAway)
          yield* Effect.gen(function* () {
            const cwd = yield* lookBeside
            const elsewhere = yield* elsewhereSince(thread.transcript.items, message, cwd)
            yield* restoreCheckpoint(cwd, id, message, undo, shown, (changes) =>
              putItem(thread, {
                id: undo,
                status: 'completed',
                content: {
                  _tag: 'FilesRestored',
                  to,
                  ...(to !== null && !isPart && { before: message }),
                  ...(isPart && { thrownAway: true }),
                  changes,
                  ...(elsewhere.length > 0 && { elsewhere }),
                },
              }),
            ).pipe(Effect.provideService(Exec, exec))
            // Sent meanwhile, to a thread that only seemed to work.
            const sent = thread.row.queue.find((queued) => !waiting.has(queued.id))
            // The start of a woken turn forgets `stopped`. For a message that is to go at once, only the turn was stopped.
            const isStopped = thread.stopped || (thread.stopRequested && thread.steering.size === 0)
            if (!sent || isStopped || live.get(id) !== thread) return yield* putBack
            thread.restoring = null
            if (isRestoring(stateOf(id))) {
              // From here on it is a turn, which putting the chat away has to end.
              yield* setState(id, { _tag: 'Starting' })
              return yield* orGiveUp(thread, beginQueued(thread, sent))
            }
            // It goes after the woken turn, unless others wait before it.
            if (thread.row.queue.find(({ at }) => at === undefined) === sent) thread.held = false
            // One that is to go at once couldn't stop that turn before it began.
            if (thread.stopRequested) yield* Effect.ignore(stopTurn(thread))
          }).pipe(Effect.onError(() => putBack))
          // Also when the window that asked for it is gone.
        }, Effect.uninterruptible),

        forkThread: Effect.fn('Threads.forkThread')(function* (id, message, isUnseen = false) {
          const { row, transcript } = yield* open(id)
          const all = transcript.items
          const index = message === null ? all.length : all.findIndex((item) => item.id === message)
          if (index < 0) return yield* gone
          const cwd = yield* Effect.orElseSucceed(folderOf({ projectId: row.projectId, threadId: id }), () => null)
          // The Mac didn't sleep while the fork worked.
          const items = all
            .slice(0, index)
            .flatMap((item) => (item.content._tag === 'Slept' ? [] : withoutReplies(item)))
          const fork: ThreadRow = {
            ...row,
            id: ThreadId.make(randomUUID()),
            title: `${row.title} · fork`,
            // As for every new thread.
            settings: withoutExtras(row.settings),
            permission: row.permission === 'full' ? 'ask' : row.permission,
            providerThreadId: null,
            providerThreadOf: null,
            // A copy would be under the folder that the chat left, and its agent go back there.
            copyOf: cwd === null || row.moves?.isConversationLeft ? null : cutAt(row, transcript.items, index, cwd),
            context: null,
            sharedSeen: null,
            moves: { ...fromHere(null, items), never: row.moves?.never ?? [] },
            upTo: null,
            away: {},
            short: null,
            wholes: [],
            queue: [],
            planning: false,
            pinned: false,
            archived: false,
            unread: null,
            unreadFrom: null,
            worked: null,
            asks: askedLast(items, { queue: [], handed: [] }, true),
            isReview: row.isReview || isUnseen,
            reviewOf: null,
          }
          yield* images.copyAll(id, fork.id)
          const kept = items.map((item) => item.id)
          if (cwd !== null)
            yield* copyCheckpoints(cwd, id, fork.id, kept).pipe(
              // Not in the chat, as its message isn't.
              Effect.andThen(message === null ? Effect.void : keepBefore(cwd, id, message, fork.id)),
              Effect.provideService(Exec, exec),
              Effect.catchCause((cause) => Effect.logWarning('checkpoints not copied', cause)),
            )
          const { account, provider } = row
          // The agent that is picked may not have come yet, or only after the part that is copied.
          const next = all.slice(index).flatMap(({ content }) => Transcript.joinedIn(content) ?? [])[0]
          const worked = row.providerThreadOf ?? row.copyOf?.account ?? account
          const by = (yield* accounts.all).find(({ id }) => id === ownerOf(worked))?.provider ?? provider
          const from = next ? next.from : by
          // Says whose work that was, also to the agent that goes on.
          const line: Item = {
            ...{ id: ItemId.make(randomUUID()), status: 'completed', at: yield* Clock.currentTimeMillis },
            content: {
              _tag: 'Notice',
              text: `${Transcript.FORKED_FROM}“${row.title}”.`,
              joined: { from, to: provider, account, since: null },
            },
          }
          yield* store.addThread(fork, [
            ...items.map(interruptIfRunning).map(asHistory),
            // What a local model was told is not for others to look up, and only this tells.
            ...(message === null || (from === 'local' && items.length > 0) ? [line] : []),
          ])
          const thread: Thread = {
            ...forWindow(fork),
            ...ofMoves(fork.moves),
            state: idleOf(fork),
            ...NOTHING_LEFT,
            handed: [],
            guess: null,
          }
          yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: [thread, ...w.threads] }))
          return thread
        }, projects.withPermit),

        mergeFork: Effect.fn('Threads.mergeFork')(function* (from, into, together) {
          const [fork, main] = [yield* open(from.id), yield* open(into)]
          for (const { row, transcript } of [fork, main]) {
            const state = stateOf(row.id)
            const isAtWork =
              isActive(state) ||
              isChecking(state) ||
              transcript.items.some(({ content, status }) => content._tag === 'Check' && status === 'running')
            const why = preparing.has(row.id)
              ? 'is still getting its worktree'
              : isRestoring(state)
                ? 'has files put back'
                : state._tag === 'AwaitingApproval'
                  ? 'waits for your answer'
                  : isAtWork
                    ? 'is still working'
                    : null
            if (why) return yield* new Rejected({ message: `“${row.title}” ${why}.` })
          }
          const there = yield* folderOf({ projectId: fork.row.projectId, threadId: from.id })
          const here = yield* folderOf({ projectId: main.row.projectId, threadId: into })
          const isApart = fork.row.worktree !== null && there !== here
          for (const folder of isApart ? [there, here] : []) {
            const active = SubscriptionRef.getUnsafe(workspace).threads.filter(({ state }) => isActive(state))
            const other = yield* findBeside(folder, active)
            if (other)
              return yield* new Rejected({ message: `Wait until “${other.title}” is done: it works in ${folder}.` })
          }
          const waiting = new Set(main.row.queue.map(({ id }) => id))
          const held: Array<Live> = []
          const letGo = Effect.suspend(() =>
            Effect.forEach(held.splice(0), (thread) => {
              const before = thread.restoring
              thread.restoring = null
              // The agent may have woken, and then the state is that turn's.
              return before && isRestoring(stateOf(thread.row.id))
                ? setState(thread.row.id, restingAs(before, thread.row))
                : Effect.void
            }),
          )
          yield* Effect.gen(function* () {
            for (const thread of [fork, main]) {
              const { id, title } = thread.row
              const before = stateOf(id)
              if (!(yield* claim(id, RESTORING)))
                return yield* new Rejected({ message: `“${title}” is still working.` })
              thread.restoring = before
              held.push(thread)
            }
            const { account, provider } = fork.row
            const since = Transcript.itemsAfter(fork.transcript.items, from.upTo)
            const first = since.map(({ content }) => Transcript.joinedIn(content)).find((joined) => joined !== null)
            const undo = ItemId.make(randomUUID())
            const at = yield* Clock.currentTimeMillis
            const save = Effect.fnUntraced(function* (changes: ReadonlyArray<PathChange>) {
              const joined = { to: provider, account, ...first, from: main.row.provider, since: from.upTo }
              const line: Item = {
                ...{ id: undo, status: 'completed', at },
                content: { _tag: 'Merged', with: from.model, changes, joined },
              }
              const items = [line, ...saidIn(from.id, since)]
              yield* images.copyAll(from.id, into)
              const patch = {
                ...toTell(main.row, main.transcript.items, line),
                moves: fromHere(main.row.moves, items),
              }
              yield* together(store.addThread({ ...main.row, ...patch }, items))
              main.row = { ...main.row, ...patch }
              yield* patchThread(into, forWindow(patch))
              for (const item of items) yield* emit(main, { _tag: 'ItemUpserted', item })
              yield* noteAsks(main, true)
              // Whatever had stopped it, there are newer messages now.
              main.restoring = stateAtStart(main.row, main.transcript.items)
            })
            yield* isApart
              ? mergeFork({ id: from.id, folder: there }, { id: into, folder: here, undo }, save).pipe(
                  Effect.provideService(Exec, exec),
                )
              : save([])
          }).pipe(
            Effect.catchCauseIf(Cause.hasDies, (cause) =>
              Effect.andThen(
                Effect.logError('not merged', cause),
                new Rejected({ message: `Nothing was merged. ${whyFailed(cause)}` }),
              ),
            ),
            Effect.ensuring(letGo),
          )
          // Sent meanwhile, to a chat that only seemed to work.
          const sent = main.row.queue.find(({ id }) => !waiting.has(id))
          if (sent && live.get(into) === main && (yield* claim(into))) yield* orGiveUp(main, beginQueued(main, sent))
        }, Effect.uninterruptible),

        adoptThread: Effect.fn('Threads.adoptThread')(function* (projectId, account, conversation) {
          yield* findProject(projectId)
          const { providerThreadId, title, worktree } = conversation
          const items = conversation.items.map(withoutReplies)
          const latest = SubscriptionRef.getUnsafe(workspace).threads.find((thread) => thread.account === account.id)
          const row = {
            id: ThreadId.make(randomUUID()),
            projectId,
            provider: account.provider,
            account: account.id,
            providerThreadOf: account.id,
            settings: latest ? withoutExtras(latest.settings) : UNSET,
            // Whatever it was allowed elsewhere.
            permission: 'ask',
            planning: false,
            context: null,
            worktree,
            queue: [],
            title,
            pinned: false,
            archived: false,
            unread: null,
            unreadFrom: null,
            worked: null,
            away: {},
          } as const
          const asks = askedLast(items, { queue: [], handed: [] }, true)
          yield* store.addThread(
            {
              ...row,
              providerThreadId,
              sharedSeen: null,
              upTo: null,
              copyOf: null,
              short: null,
              wholes: [],
              asks,
              moves: null,
              isReview: false,
              reviewOf: null,
            },
            items.map(interruptIfRunning),
          )
          const thread: Thread = {
            ...row,
            ...ofMoves(null),
            state: idleOf({ ...row, asks }),
            ...NOTHING_LEFT,
            handed: [],
            guess: null,
          }
          yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: [thread, ...w.threads] }))
          return thread
        }, projects.withPermit),

        renameProject: Effect.fn('Threads.renameProject')(function* (id, input) {
          if (id === SCRATCH) return yield* builtIn
          const name = yield* nameFrom(input)
          yield* findProject(id)
          yield* store.renameProject(id, name)
          yield* SubscriptionRef.update(workspace, (w) => ({
            ...w,
            projects: w.projects.map((project) => (project.id === id ? { ...project, name } : project)),
          }))
        }, projects.withPermit),

        useClaudesMemory: Effect.fn('Threads.useClaudesMemory')(
          function* (id, configDir) {
            const cwd = yield* folderOf({ projectId: id, threadId: null })
            const dir = yield* memory.dirOf(cwd)
            const now = yield* Clock.currentTimeMillis
            for (const thread of SubscriptionRef.getUnsafe(workspace).threads) {
              if (!isActive(thread.state) && !isChecking(thread.state) && !isAhead(thread.timer, now)) continue
              const place = { projectId: thread.projectId, threadId: thread.id }
              const theirs = yield* Effect.option(Effect.flatMap(folderOf(place), memory.dirOf))
              if (Option.isSome(theirs) && theirs.value === dir)
                return yield* new Rejected({ message: 'A chat is still working in this repo.' })
            }
            yield* memory.useClaudes(cwd, configDir)
          },
          switching.withPermit,
          Effect.uninterruptible,
        ),

        moveProject: Effect.fn('Threads.moveProject')(
          function* (id, input) {
            if (id === SCRATCH) return yield* builtIn
            const { path: from } = yield* findProject(id)
            if (yield* isFolder(from))
              return yield* new Rejected({ message: `This project’s folder is still there: ${from}` })
            const path = yield* folderAt(input)
            const other = yield* projectAt(path)
            if (other) return yield* new Rejected({ message: `The project “${other.name}” has this folder.` })
            const { threads } = SubscriptionRef.getUnsafe(workspace)
            const stays = (thread: Pick<Thread, 'projectId' | 'worktree'>) =>
              thread.projectId !== id || thread.worktree !== null
            if (threads.some((thread) => !stays(thread) && isActive(thread.state)))
              return yield* new Rejected({ message: 'A chat is still working in this project.' })
            yield* memory.move(from, path)
            yield* store.moveProject(id, from, path)
            const relocated = <A>(value: A): A =>
              JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(from), () => JSON.stringify(path)))
            forgotten = forgotten.map(([id, folder]) => [id, folder === from ? path : folder] as const)
            yield* saveForgotten
            yield* Effect.forkIn(sweep(path), scope)
            for (const thread of live.values()) {
              thread.row = { ...thread.row, moves: relocated(thread.row.moves) }
              if (stays(thread.row)) continue
              // First, or what is lost would be saved with the old one.
              thread.row = { ...thread.row, ...ELSEWHERE }
              yield* drop(thread, 'Moving the project ended')
            }
            yield* SubscriptionRef.update(workspace, (w) => ({
              ...w,
              projects: w.projects.map((project) => (project.id === id ? { ...project, path } : project)),
              threads: w.threads.map((thread) => ({
                ...thread,
                moveLine: relocated(thread.moveLine),
                ...(!stays(thread) && { context: null, away: {}, wholes: [] }),
              })),
            }))
          },
          opening.withPermit,
          projects.withPermit,
          Effect.uninterruptible,
        ),

        disallow: Effect.fn('Threads.disallow')(function* (id, rule) {
          yield* setAllowed(id, (allowed) => allowed.filter((other) => other !== rule))
        }),

        setReviewer: Effect.fn('Threads.setReviewer')(function* (id, provider, on) {
          const others = ((yield* findProject(id)).reviewers ?? []).filter((other) => other !== provider)
          yield* store.setReviewer(id, provider, on)
          yield* patchProject(id, { reviewers: on ? [...others, provider] : others })
        }),

        renameThread: Effect.fn('Threads.renameThread')(function* (id, input) {
          const title = yield* nameFrom(input)
          yield* update(yield* open(id), { title }, choose)
        }),

        deleteThread: Effect.fn('Threads.deleteThread')(function* (id) {
          const thread = yield* open(id)
          const { path } = yield* findProject(thread.row.projectId)
          const folders = [path, ...(thread.row.moves?.left ?? [])]
          yield* Effect.gen(function* () {
            // First, so that nothing can start or show the thread any more.
            live.delete(id)
            yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: w.threads.filter((t) => t.id !== id) }))
            yield* setUndoable(id, false)
            yield* Scope.close(thread.scope, Exit.void)
            for (const folder of folders) yield* forget(folder, [id])
            yield* store.deleteThread(id)
            yield* setHalted(id, false)
            yield* setAlone(id, false)
            for (const folder of folders) yield* Effect.forkIn(sweep(folder), scope)
            yield* images.deleteAll(id)
          }).pipe(Effect.uninterruptible, Effect.forkIn(scope), Effect.flatMap(Fiber.join))
        }),

        pin: Effect.fn('Threads.pin')(function* (id, pinned) {
          yield* update(yield* open(id), { pinned }, choose)
        }),

        archive: Effect.fn('Threads.archive')(function* (id, on) {
          const thread = yield* open(id)
          const patch = { archived: on !== false, unread: null, unreadFrom: null }
          /** A question needs nobody while it is put away, and is still there afterwards. */
          const putState = Effect.suspend(() => setState(id, restingAs(stateOf(id), thread.row)))
          if (on === false) {
            const { archived, queue } = thread.row
            if (!archived || undoable.has(id)) return yield* Effect.andThen(update(thread, patch, choose), putState)
            const now = yield* Clock.currentTimeMillis
            // Bringing it back is no yes to an agent at work.
            const kept = queue.map((next) =>
              next.at !== undefined && next.at <= now ? { ...next, missed: true as const } : next,
            )
            return yield* Effect.andThen(update(thread, { ...patch, queue: kept }, choose), putState)
          }
          yield* setUndoable(id, on === 'leaving')
          if (on === true) yield* dropReplies(thread)
          yield* Effect.gen(function* () {
            yield* choose(thread, patch)
            yield* patchThread(id, patch)
            yield* putState
            thread.session = null
            yield* loseLeft(thread, 'Putting the chat away ended')
            // While its files are put back there is no turn to end. That goes on, and lets go of the chat itself.
            const working = isActive(stateOf(id)) && !isRestoring(stateOf(id))
            const { scope: running } = thread
            // A message may bring the thread back before the old agent has stopped.
            thread.scope = yield* Scope.fork(threadScopes, 'parallel')
            // What is queued waits.
            thread.stopped = true
            thread.steering.clear()
            yield* Scope.close(running, Exit.void)
            // Nothing else could start meanwhile, as it still counted as working. It may have been deleted, though.
            if (working && live.get(id) === thread)
              yield* endTurn(thread, { reason: 'Stopped when the chat was put away.', obstacle: { _tag: 'CutOff' } })
          }).pipe(Effect.uninterruptible, Effect.forkIn(scope), Effect.flatMap(Fiber.join))
        }),

        look: Effect.fn('Threads.look')(function* (ids, moved, questions = false, leftAt = null) {
          lookedAt = ids
          seesQuestions = questions
          if (moved && setByUser.size > 0) {
            setByUser.clear()
            yield* saveSetByUser
          }
          const read = { unread: null, unreadFrom: null }
          for (const { id, unread, unreadFrom } of SubscriptionRef.getUnsafe(workspace).threads) {
            if ((unread ?? unreadFrom) === null || !ids.includes(id)) continue
            if (unread !== null && setByUser.get(id) === unread) continue
            const thread = yield* open(id)
            yield* patchThread(id, read)
            // It has been read, also when that can't be saved.
            yield* Effect.ignoreCause(saveRow(thread, read), { log: 'Error' })
          }
          if (leftAt === null) return
          yield* PubSub.publish(userLeft, leftAt)
          for (const [id, unread] of [...seen]) {
            const thread = live.get(id)
            // One that works again, or is checked, says so itself at its end.
            if (unread < leftAt || !thread || thread.row.archived || isActive(stateOf(id)) || isChecking(stateOf(id)))
              continue
            seen.delete(id)
            yield* patchThread(id, { unread })
            yield* Effect.ignoreCause(saveRow(thread, { unread }), { log: 'Error' })
          }
        }),
        left: Stream.fromPubSub(userLeft),
        isLookedAt: (id) => lookedAt.includes(id),
        seesQuestions: () => seesQuestions,
        setUnread: Effect.fn('Threads.setUnread')(function* (id, byUser = true) {
          const thread = yield* open(id)
          if (thread.row.archived || thread.row.unread !== null) return
          const unread = Date.now()
          yield* choose(thread, { unread })
          const marks = byUser ? setByUser : setByApp
          marks.set(id, unread)
          yield* patchThread(id, { unread })
          if (byUser) yield* saveSetByUser
        }),
        isSetUnread,

        deleteProject: Effect.fn('Threads.deleteProject')(
          function* (id) {
            if (id === SCRATCH) return yield* builtIn
            const { path } = yield* findProject(id)
            const ids = SubscriptionRef.getUnsafe(workspace).threads.flatMap((t) => (t.projectId === id ? [t.id] : []))
            const deleted = [...live.values()].filter(({ row }) => row.projectId === id)
            for (const thread of deleted) {
              live.delete(thread.row.id)
              // Whatever its agent still says has nowhere to go.
              thread.session = null
            }
            yield* SubscriptionRef.update(workspace, (w) => ({
              ...w,
              projects: w.projects.filter((project) => project.id !== id),
              threads: w.threads.filter((thread) => thread.projectId !== id),
            }))
            yield* forget(path, ids)
            const left = new Set([path])
            for (const thread of ids)
              for (const folder of yield* leftBy(thread)) {
                left.add(folder)
                yield* forget(folder, [thread])
              }
            yield* store.deleteProject(id)
            for (const folder of left) yield* Effect.forkIn(sweep(folder), scope)
            for (const thread of ids) yield* images.deleteAll(thread)
            // Agents may take seconds to stop. Nobody has to wait for that.
            for (const thread of deleted) yield* Effect.forkIn(Scope.close(thread.scope, Exit.void), scope)
          },
          opening.withPermit,
          projects.withPermit,
          Effect.uninterruptible,
        ),

        configureThread: Effect.fn('Threads.configureThread')(function* (id, accountId, settings) {
          const thread = yield* open(id)
          const { id: account, provider } = yield* accounts.find(accountId)
          const isOther = account !== thread.row.account
          yield* change(thread, { provider, account, settings })
          // The user agreed to go on with the account that the chat had.
          const queue = thread.row.queue.filter(({ by }) => by === undefined)
          if (isOther && queue.length < thread.row.queue.length) yield* update(thread, { queue })
        }),

        setPlanning: Effect.fn('Threads.setPlanning')(function* (id, planning) {
          yield* change(yield* open(id), { planning })
        }),

        setPermission: Effect.fn('Threads.setPermission')(function* (id, permission) {
          yield* change(yield* open(id), { permission })
        }),

        shorten,
        takeWhole: Effect.fn('Threads.takeWhole')(function* (id, line) {
          const thread = yield* open(id)
          const { moves, projectId, short } = thread.row
          const taken = takeWhole(thread.row, line)
          if (taken === null) return yield* new Rejected({ message: 'That conversation is with another account.' })
          const isElsewhere = taken.cwd !== (yield* folderOf({ projectId, threadId: id }))
          if (isActive(stateOf(id))) return yield* new Rejected({ message: 'This chat is still working.' })
          yield* drop(thread, 'Going back to the whole conversation ended')
          if (short) yield* forgetCopy(thread, short.providerThreadId)
          const isMoved = isElsewhere || moves?.isConversationLeft
          yield* change(thread, {
            ...taken.patch,
            ...(isMoved && { moves: { ...NO_MOVES, ...moves, isConversationLeft: isElsewhere } }),
          })
        }, Effect.uninterruptible),

        moveThread: Effect.fn('Threads.moveThread')(function* (id, worktree) {
          const thread = yield* open(id)
          if (preparing.has(id)) return yield* beingMade
          const { items } = thread.transcript
          const there = { worktree, ...(items.length > 0 && { moves: fromHere(thread.row.moves, items) }) }
          if (thread.row.providerThreadOf === null) return yield* change(thread, there)
          if (!thread.row.worktree || (yield* isFolder(thread.row.worktree.path)))
            return yield* new Rejected({
              message: 'This chat’s history belongs to its folder. Start a new chat instead.',
            })
          yield* change(thread, { ...there, ...ELSEWHERE })
        }),

        answerMove: Effect.fn('Threads.answerMove')(function* (id, answer) {
          const thread = yield* open(id)
          const line = thread.row.moves?.line
          if (!line) return
          if (answer === 'dismiss')
            return yield* patchMoves(thread, {
              line: null,
              ...(line._tag === 'Asks' && { never: [...(thread.row.moves?.never ?? []), line.folder, line.repo] }),
            })
          // From an older window.
          if ((answer === 'go') !== (line._tag === 'Asks')) return
          if (isActive(stateOf(id))) return yield* patchMoves(thread, { line: { ...line, waits: true } })
          yield* line._tag === 'Asks' ? goAlong(thread, line) : goBack(thread, line)
        }),
        beforeLeaving: (tidy) => Effect.sync(() => void leavers.push(tidy)),

        prepareWorktree: Effect.fn('Threads.prepareWorktree')(function* (id, make, goesOn = false) {
          const thread = yield* open(id)
          if (preparing.has(id)) return yield* beingMade
          if (isActive(stateOf(id))) return yield* new Rejected({ message: 'This chat is still working.' })
          if (thread.row.providerThreadOf !== null && !goesOn)
            return yield* new Rejected({ message: 'This chat already works in a folder.' })
          /** They wait for the user, who only sends what comes after this. */
          const waiting = new Set(goesOn ? thread.row.queue.map(({ id }) => id) : [])
          const ready = yield* Deferred.make<void, Rejected>()
          preparing.set(id, { ready, path: null })
          const at = (path: string) => Effect.sync(() => preparing.set(id, { ready, path }))
          /** Saving a thread that was deleted meanwhile would bring it back. */
          const isThere = () => live.get(id) === thread
          /** It is shown even if it can't be saved, and that is no reason to stop here. */
          const say = (text: string, status?: ItemStatus) =>
            isThere()
              ? Effect.ignoreCause(addItem(thread, { _tag: 'Notice', text }, status), { log: 'Error' })
              : Effect.void
          yield* savePreparing.pipe(
            // First, as what it left running can wake it, and it would work in the old folder then.
            Effect.andThen(goesOn ? drop(thread, 'Going to its worktree ended') : Effect.void),
            Effect.andThen(make(at)),
            Effect.flatMap(
              Effect.fnUntraced(function* ({ notices, stopped = false, worktree }) {
                if (!isThere()) return stopped
                if (goesOn) {
                  yield* goTo(thread, { projectId: thread.row.projectId, worktree }, { line: null }, true)
                  yield* say(`${WORKS_IN}${basename(worktree.path)}. What came before can’t be undone from here.`)
                } else {
                  yield* drop(thread, 'Going to its worktree ended')
                  yield* update(thread, { worktree }, choose)
                }
                for (const text of notices) yield* say(text)
                return stopped
              }),
            ),
            Effect.catchCauseIf(Cause.hasDies, (cause) =>
              Effect.andThen(
                Effect.logError('no worktree', cause),
                new Rejected({ message: `${notMoved} ${whyFailed(cause)}` }),
              ),
            ),
            Effect.tapError(({ message }) => say(message, 'failed')),
            Effect.onInterrupt(() => say(withoutWorktree('was quit'), 'failed')),
            Effect.flatMap((stopped) => (stopped ? setupStopped : Effect.void)),
            Effect.onExit((exit) => {
              preparing.delete(id)
              // Last, or a crash in between would go unnoticed.
              return Effect.andThen(Deferred.done(ready, exit), savePreparing)
            }),
            Effect.andThen(
              // The user may have archived it meanwhile, and a message would bring it back.
              Effect.suspend(() => {
                if (!isThere() || thread.row.archived) return Effect.void
                if (waiting.size === 0) return thread.row.queue.length > 0 ? sendFirst(thread) : Effect.void
                const sent = thread.row.queue.find(({ id }) => !waiting.has(id))
                return sent
                  ? Effect.andThen(claimTurn(thread), orGiveUp(thread, beginQueued(thread, sent)))
                  : Effect.void
              }),
            ),
            underway,
            Effect.forkIn(scope),
          )
        }),

        isPreparing: (id) => Effect.sync(() => preparing.has(id)),
        isUnderway: SubscriptionRef.changes(worksOn).pipe(
          Stream.map(({ all }) => all > 0),
          Stream.changes,
        ),
        isBusy: SubscriptionRef.changes(worksOn).pipe(
          Stream.map(({ busy }) => busy > 0),
          Stream.changes,
        ),
        underway,
        awaited,

        vacate: Effect.fn('Threads.vacate')(function* (path, remove, branch = null) {
          if (leaving.has(path)) return yield* beingRemoved
          if ([...preparing.values()].some((folder) => folder.path === path))
            return yield* new Rejected({ message: 'This worktree is still being made.' })
          const chatsInside = () =>
            SubscriptionRef.getUnsafe(workspace).threads.filter(({ worktree }) => worktree?.path === path)
          const inside = chatsInside()
          if (inside.some(({ state }) => isActive(state)))
            return yield* new Rejected({ message: 'A chat is still working in this worktree.' })
          leaving.add(path)
          yield* Effect.gen(function* () {
            for (const [guest, folder] of [...guests]) if (folder === path) yield* Fiber.interrupt(guest)
            for (const { id } of inside) {
              const thread = live.get(id)
              if (thread) yield* drop(thread, 'To remove its worktree, the app ended')
            }
            for (const { stopped, thread } of [...sessions])
              if (inside.some(({ id }) => id === thread)) yield* Deferred.await(stopped)
            yield* remove
            if (branch === null) return
            // Some may have been moved or deleted meanwhile. The folder is gone, so nothing here may fail any more.
            for (const { id, worktree } of chatsInside())
              if (worktree)
                yield* Effect.ignoreCause(
                  Effect.flatMap(open(id), (thread) => update(thread, { worktree: { ...worktree, branch } })),
                  { log: 'Error' },
                )
          }).pipe(Effect.ensuring(Effect.sync(() => leaving.delete(path))))
        }),

        workIn: Effect.fnUntraced(function* (path, work) {
          if (leaving.has(path)) return yield* beingRemoved
          const guest = yield* Effect.forkChild(work)
          guests.set(guest, path)
          return yield* Fiber.join(guest).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(guest)),
            Effect.ensuring(Effect.sync(() => guests.delete(guest))),
          )
        }),

        findProject,
        findThread,
        folderOf,
        findBeside,
        isNeeded: (id) => Effect.suspend(() => live.get(id)?.session?.api.isNeeded ?? Effect.succeed(false)),
        isAwaiting: (id) => Effect.suspend(() => live.get(id)?.session?.api.isAwaiting ?? Effect.succeed(false)),
        peek: (id) =>
          Effect.sync(() => {
            const thread = live.get(id)
            return thread ? { ...thread.transcript, wokenAt: thread.wokenAt } : null
          }),
        touched: Stream.fromPubSub(touched),
        finished: Stream.fromPubSub(finished),
        limited: Stream.fromPubSub(limited),
        lifted: Stream.fromPubSub(lifted),
        interrupted: Stream.fromPubSub(interrupted),
        cutOff: crashed.map(({ id }) => id),
        unfinished: working.flatMap((it) => (typeof it === 'string' ? [] : [{ threadId: it[0], since: it[1] }])),
        isLeaving: (id) => Effect.sync(() => undoable.has(id)),
        isHalted: (id) => Effect.sync(() => halted.has(id)),
        haltsOf: (id) => Effect.sync(() => haltsOf(id)),
        noteBack: Effect.fnUntraced(
          function* (id) {
            yield* setAlone(id, false)
            const thread = yield* open(id)
            const queue = besideSignIn(thread.row.queue)
            if (queue.length < thread.row.queue.length) yield* update(thread, { queue }, choose)
          },
          (end) => Effect.ignore(end),
        ),
        isAlone: (id) => Effect.map(open(id), isAlone),
        letGoOn: Effect.fnUntraced(function* (id) {
          yield* setHalted(id, false)
          // As after a restart: a failure would halt it again with the next message that goes by itself.
          const state = stateOf(id)
          if (state._tag !== 'Failed') return
          yield* Effect.ignore(
            Effect.flatMap(open(id), (thread) =>
              setState(id, state.triesAgain ? unsettled('resting', thread) : idleOf(thread.row)),
            ),
          )
        }),
        putItem: (id, item) => Effect.flatMap(open(id), (thread) => putItem(thread, item)),
        appendText: (id, itemId, text) =>
          Effect.flatMap(open(id), (thread) => emit(thread, { _tag: 'ItemDelta', itemId, text })),
        markUnread,
        decideBy: (decided, known, checked, kept) =>
          Effect.sync(() => {
            isDecided = decided
            isKnown = known
            isChecked = checked
            isKept = kept
          }),
        unsettle: Effect.fn('Threads.unsettle')(function* (id, how) {
          const thread = yield* open(id)
          // What was queued before a restart waits for the user.
          const checking =
            how === true && besideSignIn(thread.row.queue).length === 0 && isChecked(thread.row) ? 'queue' : how
          yield* patchThread(id, { unread: null, state: unsettled(checking, thread) })
        }),
        afterCheck: Effect.fn('Threads.afterCheck')(function* (id, mayGo) {
          const thread = live.get(id)
          if (!thread || thread.row.archived || !queuesForCheck(stateOf(id))) return false
          if (!mayGo || besideSignIn(thread.row.queue).length === 0) {
            // At once, as nothing would send what is queued from here on.
            yield* setState(id, unsettled(true, thread))
            return false
          }
          return yield* sendFirst(thread, undefined, true).pipe(
            Effect.as(true),
            Effect.catch(({ message }) =>
              // The user was faster.
              isActive(stateOf(id))
                ? Effect.succeed(true)
                : Effect.as(
                    addItem(thread, {
                      _tag: 'Notice',
                      text: `What is queued waits. ${message}`,
                      news: true,
                      waits: true,
                    }),
                    false,
                  ),
            ),
          )
        }, Effect.uninterruptible),
        settle,
        tell: Effect.fn('Threads.tell')(function* (id, text, about) {
          yield* addItem(yield* open(id), { _tag: 'Notice', text, news: true, ...about })
          yield* markUnread(id)
        }),

        listModels: Effect.fn('Threads.listModels')(function* (projectId, account, maxAge = Infinity) {
          const cwd = yield* projectFolder(projectId)
          yield* waitUntilFree(account)
          const key = { account, cwd }
          const now = yield* Clock.currentTimeMillis
          yield* Cache.invalidateWhen(models, key, ({ at }) => now - at > maxAge)
          return yield* Cache.get(models, key).pipe(
            Effect.map(({ catalog }) => catalog),
            Effect.mapError((error) => new Rejected({ message: error.message })),
          )
        }),

        listSkills: Effect.fn('Threads.listSkills')(function* (place, id) {
          const cwd = yield* folderOf(place)
          yield* waitUntilFree(id)
          const account = yield* accounts.find(id)
          const skills = yield* drivers[account.provider]
            .skills(cwd, yield* accounts.home(account))
            .pipe(Effect.mapError((error) => new Rejected({ message: error.message })))
          return [...skills, CLEAR]
        }),

        setGrant: Effect.fn('Threads.setGrant')(function* (grant, on) {
          yield* store.setGrant(grant, on)
          yield* SubscriptionRef.update(workspace, (w) => {
            const others = w.grants.filter((other) => other !== grant)
            return { ...w, grants: on ? [...others, grant] : others }
          })
        }),

        agents: Effect.sync(() => sessions.size),

        usage: Effect.fn('Threads.usage')(function* (id) {
          yield* waitUntilFree(id)
          const since = yield* Clock.currentTimeMillis
          const use = yield* usageOf(id)
          for (const thread of SubscriptionRef.getUnsafe(workspace).threads)
            if (thread.account === id && !thread.archived && isLifted(thread, use, since))
              yield* lift(thread.id, use, since).pipe(
                Effect.catchCause((cause) => Effect.logWarning('a limit still seems to last', cause)),
              )
          return use.limits
        }),

        watch: (id) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const thread = yield* open(id)
              const subscription = yield* PubSub.subscribe(thread.events)
              const { seq, transcript } = thread
              return Stream.fromSubscription(subscription).pipe(
                Stream.filter((entry) => entry.seq > seq),
                Stream.map((entry) => entry.event),
                Stream.prepend([{ _tag: 'Snapshot', ...transcript } satisfies ThreadEvent]),
              )
            }),
          ),

        contextParts: (id) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const thread = yield* open(id)
              const subscription = yield* PubSub.subscribe(refilled)
              return Stream.fromSubscription(subscription).pipe(
                Stream.filter((other) => other === id),
                Stream.prepend([id]),
                Stream.map(() => thread.row.context?.parts ?? null),
              )
            }),
          ),

        sendTurn,

        sendAgain: Effect.fn('Threads.sendAgain')(function* (id) {
          const thread = yield* open(id)
          const unsent = unsentIn(thread.transcript.items)
          if (unsent === null) return yield* nothingUnsent
          // Waiting for it would look as if nothing happened.
          if (preparing.has(id)) return yield* beingMade
          yield* claimTurn(thread)
          // What the app sent to go on is the user's now, unlike what an agent has set.
          const isToGoOn = unsent.by === 'limit' || unsent.by === 'signIn'
          yield* orGiveUp(thread, beginTurn(thread, unsent, isToGoOn ? undefined : unsent.by, true))
          return unsent
        }),

        tellEnded: Effect.fn('Threads.tellEnded')(function* (id) {
          const thread = yield* open(id)
          const ended = endedUnheard(thread.transcript.items)
          if (ended.length === 0) return
          yield* claimTurn(thread)
          const message = { text: endedAsText(ended), images: [] }
          yield* orGiveUp(thread, beginTurn(thread, message, 'ended', true, undefined, false, null))
        }),

        queueMessage,
        sendLines,
        tellRan,

        unqueueMessage: Effect.fn('Threads.unqueueMessage')(function* (id, message) {
          const thread = yield* open(id)
          const at = thread.row.queue.findIndex((queued) => queued.id === message)
          if (at < 0 || thread.handed.has(message))
            return yield* new Rejected({ message: 'This message has been sent already.' })
          // The message that is on its way to the agent no longer has to make room.
          if (thread.steering.delete(message) && thread.steering.size === 0) thread.stopRequested = false
          // The user is back, so an agent that wakes by itself doesn't wait for the sign-in again.
          if (thread.row.queue[at]?.signIn !== undefined) yield* setAlone(id, false)
          yield* update(thread, { queue: thread.row.queue.toSpliced(at, 1) }, choose)
        }),

        sendQueued: Effect.fn('Threads.sendQueued')(function* (id, by, isPast) {
          yield* sendFirst(yield* open(id), by, isPast)
        }),

        stopTask: Effect.fn('Threads.stopTask')(function* (id, task) {
          const { session } = yield* open(id)
          if (session)
            yield* session.api.stopTask(task).pipe(Effect.mapError((e) => new Rejected({ message: e.message })))
        }),

        askSide: Effect.fn('Threads.askSide')(function* (id, question, earlier) {
          const { row, session } = yield* open(id)
          if (row.provider === 'local')
            return yield* new Rejected({ message: 'A local model can’t answer on the side.' })
          if (!session) {
            const isSoon = stateOf(id)._tag === 'Starting'
            const why = isSoon ? 'is still starting. Ask again in a moment.' : 'isn’t running in this chat now.'
            return yield* new Rejected({ message: `${PROVIDER_NAMES[row.provider]} ${why}` })
          }
          return yield* session.api.askSide(question, earlier).pipe(
            Effect.map((answer) => takeReplies(answer).text),
            Effect.mapError((e) => new Rejected({ message: e.message })),
          )
        }),

        askAgain: Effect.fn('Threads.askAgain')(function* (id, step) {
          const { row, session } = yield* open(id)
          const { account: accountId, projectId, providerThreadId, providerThreadOf, settings, title } = row
          const { askAgain } = drivers[row.provider]
          if (!askAgain || providerThreadId === null || providerThreadOf !== accountId)
            return yield* new Rejected({
              message: 'Only Claude can go back to a step, in a conversation that it still has.',
            })
          const cwd = yield* folderOf({ projectId, threadId: id })
          const whose = yield* Effect.provideService(whoseCode(cwd, session?.whose), Exec, exec)
          const home = yield* accounts.home(yield* accounts.find(accountId))
          const { grants } = SubscriptionRef.getUnsafe(workspace)
          return yield* Effect.gen(function* () {
            const looksBack = whose !== 'strange' && !row.isReview && projectId !== SCRATCH
            const ownTools = yield* tools.admit(id, row.provider, looksBack)
            return yield* askAgain({
              ...{ cwd, whose, home, grants, title, providerThreadId, settings },
              // The agent knows only the command.
              step: step.endsWith(CHANGES) ? ItemId.make(step.slice(0, -CHANGES.length)) : step,
              tools: ownTools,
            })
          }).pipe(
            Effect.scoped,
            Effect.mapError((e) => new Rejected({ message: e.message })),
          )
        }),

        continueAfterLimit: Effect.fn('Threads.continueAfterLimit')(function* (id, by) {
          const thread = yield* open(id)
          if (isActive(stateOf(id))) return yield* new Rejected({ message: 'This chat is still working.' })
          const obstacle = obstacleIn(thread.transcript.items)
          if (obstacle?._tag !== 'Limit' || obstacle.resetsAt === null)
            return yield* new Rejected({ message: 'It is not known when this chat can go on.' })
          const at = continuesAt(obstacle.resetsAt)
          const next = {
            id: QueuedId.make(randomUUID()),
            ...GO_ON,
            ...seenIn(thread.transcript.items),
            at,
            ...(by && { by }),
          }
          const queue = [next, ...thread.row.queue.filter(({ at, signIn }) => at === undefined || signIn !== undefined)]
          yield* update(thread, { queue }, choose)
        }),

        continueAfterSignIn: Effect.fn('Threads.continueAfterSignIn')(function* (id, profile) {
          const thread = yield* open(id)
          const { archived, queue } = thread.row
          if (archived || isActive(stateOf(id)) || isTimed(thread.row) || !isAlone(thread)) return
          const next = {
            id: QueuedId.make(randomUUID()),
            ...SIGNED_IN,
            ...seenIn(thread.transcript.items),
            at: yield* Clock.currentTimeMillis,
            by: 'signIn' as const,
            signIn: profile,
          }
          yield* update(thread, { queue: [next, ...queue] }, choose)
        }),

        interrupt: Effect.fn('Threads.interrupt')(function* (id) {
          const thread = yield* open(id)
          thread.stopped = true
          thread.steering.clear()
          yield* PubSub.publish(interrupted, id)
          yield* stopTurn(thread)
        }),

        askUser: Effect.fn('Threads.askUser')(function* (id, question, yes = 'accept') {
          const thread = yield* open(id)
          if (!isActive(stateOf(id)) || isAlone(thread) || isAskedToReview(thread.transcript.items)) return null
          const approval = {
            _tag: 'Action',
            id: ApprovalId.make(randomUUID()),
            ...question,
            options: [yes, 'decline'],
          } as const
          const answer = yield* Deferred.make<Answer | null>()
          thread.asking.set(approval.id, answer)
          yield* onEvent(thread, { _tag: 'ApprovalRequested', approval })
          const given = yield* Deferred.await(answer).pipe(
            // The agent no longer waits for it.
            Effect.onInterrupt(() => {
              thread.asking.delete(approval.id)
              return onEvent(thread, { _tag: 'ApprovalResolved', id: approval.id })
            }),
          )
          if (given === null || isRefusal(given)) return given
          return given === yes ? 'accept' : 'decline'
        }),
        respond,
        stay,
        leaveUnanswered: Effect.fn('Threads.leaveUnanswered')(function* (id) {
          const thread = yield* open(id)
          const asking = askingIn(thread.transcript.items, waitingOf(thread))
          // Claude has decided that itself, so it needs no word of it.
          for (const { content, ...item } of asking)
            if (content._tag === 'AgentMessage' && content.wentOn !== undefined)
              yield* putItem(thread, { ...item, content: Struct.omit(content, ['asks', 'wentOn']) })
          // Its card hides what a later reply offers, so that is still to be answered.
          yield* asking.length > 0 ? noteAsks(thread, !isActive(stateOf(id))) : dropReplies(thread)
          const state = stateOf(id)
          if (state._tag === 'Running') return yield* tellAsks(thread)
          yield* setState(
            id,
            state._tag === 'Idle' && state.checking ? unsettled(state.checking, thread) : restingAs(state, thread.row),
          )
        }),
        cancelLeave: Effect.fn('Threads.cancelLeave')(function* (id) {
          const thread = yield* open(id)
          if (thread.turn) thread.turn.asksUntil = null
          for (const approval of thread.transcript.approvals) yield* stay(id, approval.id)
          const { queue } = thread.row
          if (queue.some(({ leaves }) => leaves))
            yield* update(thread, { queue: queue.map(({ leaves: _, ...message }) => message) })
        }),

        signIn: (id) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* hold(id, 'Signing in anew ended')
              const signingIn = yield* accounts.signIn(id)
              // It may be somebody else's login, with other models. Even a cancelled sign-in can end the old one.
              yield* disown(id)
              yield* Effect.addFinalizer(() => Cache.invalidateAll(models))
              return signingIn
            }),
          ),

        removeAccount: Effect.fn('Threads.removeAccount')(function* (id) {
          yield* hold(id, 'Removing its account ended')
          // Also when it fails: it may be signed out by then.
          yield* accounts.remove(id).pipe(Effect.ensuring(Cache.invalidateAll(models)))
        }, Effect.scoped),
      })
    }),
  ).pipe(Layer.provideMerge(Ports.layer))
}

/** The agent has a message once that is completed: a turn began with it, so it is in the agent's conversation. */
const isOnItsWay = ({ content, status }: Item) => status === 'running' && content._tag === 'UserMessage'
/** Not for one that can't be saved: that is still in the queue or the message box. */
const failIfUnsent = (item: Item): Item => (isOnItsWay(item) ? { ...item, status: 'failed' } : item)

/** In a fork: what stopped the first chat doesn't stop this one. Not failed either, or it would turn red. */
const asHistory = (item: Item): Item => {
  if (item.content._tag === 'UserMessage' && item.content.list) {
    // How far that list is says the other chat.
    const { list: _, ...content } = item.content
    return { ...item, content }
  }
  if (item.content._tag !== 'Notice' || !item.content.obstacle) return item
  const { obstacle: _, ...content } = item.content
  return { ...item, status: 'completed', content }
}

/** A plan is never cut off: it is as far as it got. */
const interruptIfRunning = (item: Item): Item => {
  const { content, status } = item
  if (status !== 'running') return item
  if (content._tag === 'Plan') return { ...item, status: 'completed' }
  if (content._tag === 'Workflow') return { ...item, status: 'interrupted', content: ended(content) }
  if (content._tag === 'Subagent') return { ...item, status: 'interrupted', content: endedSubagent(content) }
  const hasWaited = content._tag === 'Check' && Transcript.isWaiting(content.output)
  return { ...item, status: 'interrupted', content: hasWaited ? { ...content, output: '' } : content }
}
