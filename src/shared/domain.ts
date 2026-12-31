import { Schema } from 'effect'
import { Finding } from './findings.ts'

export const ProjectId = Schema.String.pipe(Schema.brand('ProjectId'))
export type ProjectId = typeof ProjectId.Type
export const ThreadId = Schema.String.pipe(Schema.brand('ThreadId'))
export type ThreadId = typeof ThreadId.Type
export const ItemId = Schema.String.pipe(Schema.brand('ItemId'))
export type ItemId = typeof ItemId.Type
export const ApprovalId = Schema.String.pipe(Schema.brand('ApprovalId'))
export type ApprovalId = typeof ApprovalId.Type
export const AccountId = Schema.String.pipe(Schema.brand('AccountId'))
export type AccountId = typeof AccountId.Type
/** Has the conversations that an account can't open any more, say after another sign-in. */
export const formerly = (id: AccountId) => AccountId.make(`formerly ${id}`)
/** The account that has, or had, those conversations. */
export const ownerOf = (id: AccountId) => AccountId.make(id.replace(/^formerly /, ''))

export const Provider = Schema.Literals(['codex', 'claude', 'local'])
/** `local` is Codex too, but with a model that runs on this computer. */
export type Provider = typeof Provider.Type
export const PROVIDER_NAMES: Record<Provider, string> = { codex: 'Codex', claude: 'Claude', local: 'Local' }
/** Those that need a sign-in. */
export const HostedProvider = Schema.Literals(['codex', 'claude'])
export type HostedProvider = typeof HostedProvider.Type

/** One sign-in to an agent. */
export const Account = Schema.Struct({
  id: AccountId,
  provider: Provider,
  /** `own` is the login the user's own CLI uses; the app never changes it. `added` lives in a folder of the app's, as does that of `local`. */
  kind: Schema.Literals(['own', 'added']),
  name: Schema.String,
})
export type Account = typeof Account.Type

/** The name of an agent, with that of the account when it has two. */
export const accountLabel = ({ id, name, provider }: Account, accounts: ReadonlyArray<Account>) =>
  accounts.some((other) => other.provider === provider && other.id !== id)
    ? `${PROVIDER_NAMES[provider]} · ${name}`
    : PROVIDER_NAMES[provider]

/** Set when the user's own settings for Claude say that it guesses no next message. */
const noGuesses = Schema.optionalKey(Schema.Literal(true))
export const AccountStatus = Schema.Union([
  /** `command`: what signs the user's own login in, in a terminal. Null for an added account, which the app can sign in. */
  Schema.TaggedStruct('SignedOut', { command: Schema.NullOr(Schema.String), noGuesses }),
  /**
   * `as`: whatever the agent tells about the login, for the user to recognise it. That doesn't say that its service
   * still takes it, so `command` comes with this too, but only for the user's own login.
   */
  Schema.TaggedStruct('SignedIn', {
    as: Schema.NullOr(Schema.String),
    command: Schema.optionalKey(Schema.String),
    /** The latest moment at which the login ends, however much it is used. It can be three days earlier. */
    endsAt: Schema.optionalKey(Schema.Number),
    noGuesses,
  }),
])
export type AccountStatus = typeof AccountStatus.Type

export const SignInStep = Schema.Union([
  /** What the agent opened in the browser. */
  Schema.TaggedStruct('Link', { url: Schema.String }),
  Schema.TaggedStruct('CodeRejected', { reason: Schema.String }),
])
export type SignInStep = typeof SignInStep.Type

/** What a thread asks its agent for. `null` leaves it to the user's own settings for that agent. */
export const Settings = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  speed: Schema.NullOr(Schema.String),
  /** It plans and runs many subagents by itself. */
  ultracode: Schema.NullOr(Schema.Boolean),
})
export type Settings = typeof Settings.Type
export const UNSET: Settings = { model: null, effort: null, speed: null, ultracode: null }
/** With this effort, one turn of Codex can go on for a day. */
export const PERSISTENT = 'persistent'
/** For another chat. What costs extra is chosen for each. */
export const withoutExtras = (settings: Settings): Settings => ({
  ...settings,
  effort: settings.effort === PERSISTENT ? null : settings.effort,
  speed: null,
  ultracode: null,
})

/** What an agent may do without asking, from least to most. */
export const Permission = Schema.Literals(['ask', 'edit', 'full'])
export type Permission = typeof Permission.Type

/** What agents may do beyond the permission of their thread: write memory unasked, look at pages in the user's Chrome. */
export const Grant = Schema.Literals(['memory', 'chrome'])
export type Grant = typeof Grant.Type

const Named = Schema.Struct({ name: Schema.String, tokens: Schema.Number })
/** Something that takes space in a context, and what that consists of, if that is known. */
export const ContextPart = Schema.Struct({ ...Named.fields, inside: Schema.Array(Named) })
export type ContextPart = typeof ContextPart.Type
/** How full an agent's conversation is, in tokens. */
export const ContextUse = Schema.Struct({ used: Schema.Number, size: Schema.Number })
export type ContextUse = typeof ContextUse.Type
/** With what `used` consists of. Too much to send with every thread. */
export const ContextFill = Schema.Struct({
  ...ContextUse.fields,
  /** Not there when the agent doesn't tell. */
  parts: Schema.optionalKey(Schema.Array(ContextPart)),
})
export type ContextFill = typeof ContextFill.Type

/** A limit of the plan that an account is on. */
export const UsageLimit = Schema.Struct({
  /** How often it starts again. */
  period: Schema.String,
  /** Set when it only counts one model. */
  model: Schema.NullOr(Schema.String),
  /** From 0 to 100. */
  percent: Schema.Number,
  /** In milliseconds, as `Date.now()`. */
  resetsAt: Schema.NullOr(Schema.Number),
})
export type UsageLimit = typeof UsageLimit.Type
/** How much of its plan an account has used. */
export interface PlanUse {
  readonly limits: ReadonlyArray<UsageLimit>
  /** Whether the plan may be used, whatever the limits say. Null when the agent could tell but doesn't know. */
  readonly allowed: boolean | null
  /**
   * Resets that the account has saved, at least one. `first`: the one that ends first, if the agent tells more than how
   * many there are.
   */
  readonly resets?: {
    readonly count: number
    readonly first: { readonly id: string; readonly until: number | null } | null
  }
}

/** What stopped a turn but is no reason not to go on, now or later. */
export const Obstacle = Schema.Union([
  /** The plan of the account is used up. What isn't known is null. */
  Schema.TaggedStruct('Limit', {
    limit: Schema.NullOr(Schema.Struct({ period: UsageLimit.fields.period, model: UsageLimit.fields.model })),
    resetsAt: UsageLimit.fields.resetsAt,
  }),
  /** The agent's service has too much to do, or a fault of its own. */
  Schema.TaggedStruct('Busy', {}),
  /** That service couldn't be reached, for longer than the agent waits. */
  Schema.TaggedStruct('Offline', {}),
  /** The agent's service no longer takes the login. */
  Schema.TaggedStruct('SignedOut', {}),
  /** The app was quit, or crashed, or the Mac slept, while the agent worked or waited for the user. */
  Schema.TaggedStruct('CutOff', {
    /** Only in the state of a thread: the message that it was about never reached the agent. */
    unsent: Schema.optionalKey(Schema.Literal(true)),
    /** When the app was quit or crashed: one moment for all that this stopped. In the state of a thread only the newest. */
    at: Schema.optionalKey(Schema.Number),
  }),
])
export type Obstacle = typeof Obstacle.Type
/** Why a turn failed. `reason` is what the agent says about it. */
export const Failure = Schema.Struct({ reason: Schema.String, obstacle: Schema.optionalKey(Obstacle) })
export type Failure = typeof Failure.Type

/** Tokens that an agent used. None of them is in two of the numbers. */
export const TokenUse = Schema.Struct({
  input: Schema.Number,
  /** Input that was read from the cache. */
  cached: Schema.Number,
  output: Schema.Number,
  /** In dollars, at the prices of the API, if the agent tells. */
  cost: Schema.NullOr(Schema.Number),
})
export type TokenUse = typeof TokenUse.Type

const Choice = Schema.Struct({ id: Schema.String, name: Schema.String })
export const Model = Schema.Struct({
  ...Choice.fields,
  efforts: Schema.Array(Schema.String),
  defaultEffort: Schema.NullOr(Schema.String),
  /** Empty when there is no choice. */
  speeds: Schema.Array(Choice),
  defaultSpeed: Schema.String,
  ultracode: Schema.Boolean,
})
export type Model = typeof Model.Type

export const Catalog = Schema.Struct({
  models: Schema.Array(Model),
  /** What the user's own settings come down to. */
  defaults: Settings,
})
export type Catalog = typeof Catalog.Type

export const Project = Schema.Struct({
  id: ProjectId,
  name: Schema.String,
  path: Schema.String,
  /** First words of commands that agents may run here without asking, like `npm test`. */
  allowed: Schema.Array(Schema.String),
  /** Agents that may review the changes of another one here, as the user said on a card. */
  reviewers: Schema.optionalKey(Schema.Array(HostedProvider)),
})
export type Project = typeof Project.Type
/** The project of the chats that belong to none. The app made its folder, so it can't be renamed or deleted. */
export const SCRATCH = ProjectId.make('scratch')

/** Runs when a message starts with `/name`. */
export const Skill = Schema.Struct({ name: Schema.String, description: Schema.String })
export type Skill = typeof Skill.Type

/** What every agent gets in a project. */
export const ProjectContext = Schema.Struct({
  /** Paths of the files with instructions. */
  instructions: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  mcpServers: Schema.Array(Schema.String),
})
export type ProjectContext = typeof ProjectContext.Type

/** Why an agent's turn stands still for now. It goes on by itself. */
export const Retry = Schema.Union([
  /** Its service has too much to do, or a fault of its own. */
  Schema.TaggedStruct('Busy', { attempt: Schema.Number, of: Schema.Number }),
  Schema.TaggedStruct('Offline', {}),
  /** The plan is used up until then, in milliseconds. */
  Schema.TaggedStruct('Limit', { resetsAt: Schema.Number }),
  /** It makes the conversation shorter, which can take a while. */
  Schema.TaggedStruct('Shortening', {}),
  /** It waits by its own choice until then, in milliseconds. */
  Schema.TaggedStruct('Resting', { until: Schema.Number }),
])
export type Retry = typeof Retry.Type

export const ThreadState = Schema.Union([
  /**
   * `checking`: a check decides whether the agent goes on, so it isn't known yet whether this is the end. `queue`: what
   * is queued, also by then, goes once that has passed. `resting`: the app sends it on before long. `asks` as for one that runs: the question is still open.
   */
  Schema.TaggedStruct('Idle', {
    checking: Schema.optionalKey(Schema.Literals([true, 'queue', 'resting'])),
    asks: Schema.optionalKey(Schema.Number),
  }),
  /** `restoring`: no agent starts, the files are put back. */
  Schema.TaggedStruct('Starting', { restoring: Schema.optionalKey(Schema.Literal(true)) }),
  /** `asks`, in milliseconds, is when it last asked something that it goes on without. */
  Schema.TaggedStruct('Running', { retry: Schema.optionalKey(Retry), asks: Schema.optionalKey(Schema.Number) }),
  /** `since`, in milliseconds, is when it first had a question. `approvalId` is the oldest one still open. */
  Schema.TaggedStruct('AwaitingApproval', { since: Schema.Number, approvalId: ApprovalId }),
  /** `triesAgain`: the app sends it on before long. */
  Schema.TaggedStruct('Failed', { ...Failure.fields, triesAgain: Schema.optionalKey(Schema.Literal(true)) }),
])
export type ThreadState = typeof ThreadState.Type

export const isActive = (state: ThreadState) => state._tag !== 'Idle' && state._tag !== 'Failed'
/** Since when the user has a question to answer, in milliseconds. Null when there is none. */
export const askedAt = (state: ThreadState) =>
  state._tag === 'AwaitingApproval'
    ? state.since
    : state._tag === 'Running' || state._tag === 'Idle'
      ? (state.asks ?? null)
      : null
/** The same while it works. Once it has finished, that is the news, and the question only stays open. */
export const askedAtWork = (state: ThreadState) => (isActive(state) || isChecking(state) ? askedAt(state) : null)
/** Whether its local model is gone. Only the user starts that again, so it may wait for ever. */
export const needsModel = ({ provider, state }: Pick<Thread, 'provider' | 'state'>) =>
  provider === 'local' && state._tag === 'Running' && state.retry?._tag === 'Offline'
export const isRestoring = (state: ThreadState) => state._tag === 'Starting' && state.restoring === true
export const isResting = (state: ThreadState) => state._tag === 'Idle' && state.checking === 'resting'
/** Whether what is queued goes by itself once a check has passed. */
export const queuesForCheck = (state: ThreadState) => state._tag === 'Idle' && state.checking === 'queue'
/** Whether it isn't known yet that the agent is done, as it also is while it rests. */
export const isChecking = (state: ThreadState) => state._tag === 'Idle' && state.checking !== undefined
/** Whether the app may send it on before long, though its agent does nothing now. */
export const mayGoOn = (state: ThreadState) =>
  isChecking(state) || (state._tag === 'Failed' && state.triesAgain === true)

/** A folder with its own checkout of the project's repo, next to the project's. */
export const Worktree = Schema.Struct({
  path: Schema.String,
  /** The commit or branch its changes are compared with, null when nobody said. */
  base: Schema.NullOr(Schema.String),
  /** The branch it had when the app removed it. */
  branch: Schema.optionalKey(Schema.String),
})
export type Worktree = typeof Worktree.Type

/** What a chat asks or tells once its work went on in another repo. `waits`: the user agreed during a turn. */
export const MoveLine = Schema.Union([
  /** `folder` is where the work is. `repo` is the project of that, which the app may not have. */
  Schema.TaggedStruct('Asks', { folder: Schema.String, repo: Schema.String, waits: Schema.Boolean }),
  Schema.TaggedStruct('Moved', {
    from: Schema.Struct({ projectId: ProjectId, worktree: Schema.NullOr(Worktree) }),
    waits: Schema.Boolean,
  }),
])
export type MoveLine = typeof MoveLine.Type
/** `dismiss` also says no to the question. */
export const MoveAnswer = Schema.Literals(['go', 'back', 'dismiss'])
export type MoveAnswer = typeof MoveAnswer.Type

/** Where files, git and terminals work: the folder of a thread, or that of the project. */
export const Place = Schema.Struct({ projectId: ProjectId, threadId: Schema.NullOr(ThreadId) })
export type Place = typeof Place.Type

/** What an agent left running while it goes on, or has finished: a dev server, for example. */
export const BackgroundTask = Schema.Struct({ id: Schema.String, name: Schema.String })
export type BackgroundTask = typeof BackgroundTask.Type

/** The newest line that one of those printed, and when. Never saved, and only for its chat: it can hold secrets. */
export const Printed = Schema.Struct({ id: Schema.String, line: Schema.String, at: Schema.Number })
export type Printed = typeof Printed.Type

/** A question that was asked beside the conversation, which knows nothing of it. */
export const SideAnswer = Schema.Struct({ question: Schema.String, answer: Schema.String })
export type SideAnswer = typeof SideAnswer.Type

/** What an agent set to go on by itself later: the soonest of those, in milliseconds. Null when it doesn't say when. */
export const Timer = Schema.Struct({ at: Schema.NullOr(Schema.Number) })
export type Timer = typeof Timer.Type

/** A thread's title until its first message or the user gives it one. */
export const NEW_THREAD = 'New chat'
/** Another name, so that it isn't taken for one to start something else in. */
export const NEW_REVIEW = 'New review'

/** The name of a file that the app made for an image. */
export const ImageId = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/)).pipe(
  Schema.brand('ImageId'),
)
export type ImageId = typeof ImageId.Type

/**
 * The last item that the user saw when they wrote a message, null when there was none: it answers no question that came
 * after it. Messages from before this don't have it, and count as written when they were sent.
 */
const upTo = Schema.optionalKey(Schema.NullOr(ItemId))

/** A command that the user ran here from the message box, and how it ended. */
export const Ran = Schema.Struct({ command: Schema.String, code: Schema.Number })
export type Ran = typeof Ran.Type
const ran = Schema.optionalKey(Ran)

/** Which line of a list of the user's a message is. The agent gets those one at a time. */
export const ListLine = Schema.Struct({ id: Schema.String, at: Schema.Number, line: Schema.String })
export type ListLine = typeof ListLine.Type

/** What the user says to the agent. */
export const Message = Schema.Struct({
  text: Schema.String,
  images: Schema.Array(ImageId),
  upTo,
  /** With it the user has the agent kept going, and leaves: what only they can decide has to be asked first. */
  leaves: Schema.optionalKey(Schema.Literal(true)),
  /** The text tells of this instead of what the user wrote. */
  ran,
  list: Schema.optionalKey(ListLine),
})
export type Message = typeof Message.Type

export const QueuedId = Schema.String.pipe(Schema.brand('QueuedId'))
export type QueuedId = typeof QueuedId.Type
/** A message that is sent when the turn ends. */
export const QueuedMessage = Schema.Struct({
  id: QueuedId,
  ...Message.fields,
  /** Goes by itself at this moment, as `Date.now()`, unless something else was sent by then. Always the first one. */
  at: Schema.optionalKey(Schema.Number),
  /** That moment passed while the chat was in the archive, so it waits for the user. */
  missed: Schema.optionalKey(Schema.Literal(true)),
  /** The app added it: the user has switched on that chats go on after a limit, or nobody is in the chat. */
  by: Schema.optionalKey(Schema.Literals(['limit', 'signIn'])),
  /** The AWS profile that has to work first. `at` is since when it waits for that. Only a limit goes before it. */
  signIn: Schema.optionalKey(Schema.String),
})
export type QueuedMessage = typeof QueuedMessage.Type

/** The newest turn: when it began and when it ended, which stays null when the app was gone by then. */
export const Worked = Schema.Struct({ from: Schema.Number, to: Schema.NullOr(Schema.Number) })
export type Worked = typeof Worked.Type

export const Thread = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  provider: Provider,
  /** Stays when the account is removed, and then belongs to none. */
  account: AccountId,
  /** Whose conversation the agent has: not `account` until the first turn after a switch, null before the first one. */
  providerThreadOf: Schema.NullOr(AccountId),
  /** The other accounts with a conversation of this thread to go back to, and the last item that each knows. */
  away: Schema.Record(AccountId, Schema.Struct({ upTo: ItemId })),
  /** The items that say that it goes on from a summary, each with whose whole conversation can be taken back there. */
  wholes: Schema.optionalKey(Schema.Array(Schema.Struct({ item: ItemId, account: AccountId }))),
  settings: Settings,
  permission: Permission,
  /** Whether the agent only makes a plan for now, and changes nothing. */
  planning: Schema.Boolean,
  /** Of the conversation that `providerThreadOf` has. Null until the agent tells. */
  context: Schema.NullOr(ContextUse),
  /** Null when it works in the project's folder. */
  worktree: Schema.NullOr(Worktree),
  moveLine: Schema.NullOr(MoveLine),
  /** The last item from before it came to its folder, or of a fork merged into it: what ran until then says nothing of it. */
  cameAfter: Schema.NullOr(ItemId),
  /** In the order they are sent. While the thread is idle they wait for the user. */
  queue: Schema.Array(QueuedMessage),
  /** Those in the queue that the agent has but didn't read yet, so they can't be changed. */
  handed: Schema.Array(QueuedId),
  title: Schema.String,
  /** The chat whose agent had its changes reviewed here. */
  reviewOf: Schema.optionalKey(Schema.NullOr(ThreadId)),
  /** Kept above the others of its project. */
  pinned: Schema.Boolean,
  /** Out of the way, with its agent stopped, until the next message. */
  archived: Schema.Boolean,
  /** When it finished, in milliseconds, if the user hasn't looked since. */
  unread: Schema.NullOr(Schema.Number),
  /** The message whose turn was the first to end since the user looked. Others can follow it from the queue. */
  unreadFrom: Schema.NullOr(ItemId),
  worked: Schema.NullOr(Worked),
  state: ThreadState,
  /** It ends with the agent. */
  background: Schema.Array(BackgroundTask),
  /** It ends with the agent too. */
  timer: Schema.NullOr(Timer),
  /** What the user may well write next, until the next turn has ended. Never sent or saved by itself. */
  guess: Schema.NullOr(Schema.String),
})
export type Thread = typeof Thread.Type

export const Workspace = Schema.Struct({
  accounts: Schema.Array(Account),
  grants: Schema.Array(Grant),
  projects: Schema.Array(Project),
  threads: Schema.Array(Thread),
})
export type Workspace = typeof Workspace.Type

export const ItemStatus = Schema.Literals(['running', 'completed', 'failed', 'declined', 'interrupted'])
export type ItemStatus = typeof ItemStatus.Type

export const PathChange = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(['add', 'delete', 'update']),
})
export type PathChange = typeof PathChange.Type
export const FileChange = Schema.Struct({
  ...PathChange.fields,
  diff: Schema.String,
  /** Only that it changed is known. Without this an empty diff is one of an empty file. */
  lacksDiff: Schema.optionalKey(Schema.Literal(true)),
})
export type FileChange = typeof FileChange.Type

/** A bug that a test shows: the app saw it fail without the changes and pass with them. */
export const BugFind = Schema.Struct({
  /** What goes wrong for the user. */
  line: Schema.String,
  /** What should happen, and where that is written. */
  should: Schema.String,
  why: Schema.String,
  /** The test and a possible fix. */
  changes: Schema.Array(FileChange),
})
export type BugFind = typeof BugFind.Type

/** What went wrong in a command, where that is known. */
export const Wrong = Schema.Literals(['tests', 'errors'])
export type Wrong = typeof Wrong.Type
export const WRONG: Readonly<Record<Wrong, string>> = { tests: 'tests failed', errors: 'errors found' }

export const PlanStep = Schema.Struct({
  text: Schema.String,
  status: Schema.Literals(['pending', 'running', 'completed']),
})
export type PlanStep = typeof PlanStep.Type

/** Some of a workflow's agents, by how far they are. Without a name when its script has no phases. */
export const WorkflowPhase = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  failed: Schema.Array(Schema.Struct({ name: Schema.String, why: Schema.String })),
  /** `since` is when it began, and `now` what it does. */
  running: Schema.Array(
    Schema.Struct({ name: Schema.String, since: Schema.Number, now: Schema.optionalKey(Schema.String) }),
  ),
  waiting: Schema.Array(Schema.String),
  done: Schema.Array(Schema.String),
  stopped: Schema.Array(Schema.String),
})

/** What the app itself sends an agent a message about, when the user switched that on or agreed to it. */
export const Errand = Schema.Literals([
  'check',
  'gone',
  'pullRequest',
  'followUp',
  'limit',
  'signIn',
  'keepGoing',
  'review',
  'ended',
])
export type Errand = typeof Errand.Type
const ERRANDS: Record<Errand, { readonly sent: string; readonly lost: string }> = {
  check: {
    sent: 'Sent the failed check to the agent',
    lost: 'The failed check did not reach the agent',
  },
  gone: {
    sent: 'Asked the agent about what is gone',
    lost: 'The question about what is gone did not reach the agent',
  },
  pullRequest: {
    sent: 'Sent what is new on the pull request to the agent',
    lost: 'What is new on the pull request did not reach the agent',
  },
  followUp: {
    sent: 'Sent the agent its own follow-up',
    lost: 'The agent’s own follow-up did not reach it',
  },
  limit: {
    sent: 'Went on by itself after the plan limit',
    lost: 'Could not go on by itself after the plan limit',
  },
  signIn: {
    sent: 'Went on by itself after your AWS sign-in',
    lost: 'Could not go on by itself after your AWS sign-in',
  },
  keepGoing: {
    sent: 'Went on with what is left',
    lost: 'Could not go on with what is left',
  },
  review: {
    sent: 'Asked for a review of the changes',
    lost: 'The request for a review did not reach the agent',
  },
  ended: {
    sent: 'Told the agent how its command ended',
    lost: 'How its command ended did not reach the agent',
  },
}
/** What became of it. Its message is `interrupted` when the user stopped it before the agent had it. */
export const errandLine = (by: Errand, status: ItemStatus) =>
  ERRANDS[by][status === 'failed' || status === 'interrupted' ? 'lost' : 'sent']

/** The line in place of a message that the user didn't write: what the app sent, or how their command ended. Null for their own words. */
export const lineInstead = (
  { by, ran }: { readonly by?: Errand; readonly ran?: Ran },
  status: ItemStatus,
): string | null => {
  if (ran) return `You ran ${ran.command.replace(/\s+/g, ' ')}${ran.code === 0 ? '' : ', which failed'}`
  return by === undefined ? null : errandLine(by, status)
}

/** What a step does to files. One that was declined or stopped may have changed nothing, or only some of them. */
export const changeLine = (
  status: ItemStatus,
  changes: ReadonlyArray<PathChange>,
  nameOf = ({ path }: PathChange) => path,
) => `${status === 'completed' ? 'Changed' : 'Change'} ${changes.map(nameOf).join(', ')}`

export const Question = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      /** What it would look like, such as a sketch in characters. */
      preview: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Whether more than one option can be chosen. */
  many: Schema.Boolean,
  /** Whether the user can also say something else. */
  open: Schema.Boolean,
  secret: Schema.Boolean,
})
export type Question = typeof Question.Type

/** An agent that comes to a chat, after `from` if that is known. `since`: the last item of its own conversation, if it has one. */
export const Joined = Schema.Struct({
  from: Schema.NullOr(Provider),
  to: Provider,
  /** Older notices don't have it. */
  account: Schema.optionalKey(AccountId),
  since: Schema.NullOr(ItemId),
})
export type Joined = typeof Joined.Type

const Deed = Schema.Union([
  /** On the server. `branch`: another than the one that was checked out. */
  Schema.TaggedStruct('Pushed', { how: Schema.Literals(['forced', 'deleted', 'tag', 'branch']), ref: Schema.String }),
  /** By its whole path, outside the checkout, or in it where git ignores it. */
  Schema.TaggedStruct('Wrote', {
    path: Schema.String,
    /** The checkout whose own changes do show it, once the chat goes there. */
    shownIn: Schema.optionalKey(Schema.String),
    deleted: Schema.optionalKey(Schema.Literal(true)),
  }),
])
export type Deed = typeof Deed.Type

/** What an agent goes on with once it made its conversation shorter. */
export const Summary = Schema.Struct({
  text: Schema.String,
  /** Whether it still has the last messages before that word for word. The summary doesn't know of those. */
  keptLast: Schema.Boolean,
})
export type Summary = typeof Summary.Type

export const ItemContent = Schema.Union([
  Schema.TaggedStruct('UserMessage', {
    text: Schema.String,
    images: Schema.optionalKey(Schema.Array(ImageId)),
    /** Not there when the user sent it. */
    by: Schema.optionalKey(Errand),
    /** The agent got it while it worked on the message before, with which the files are kept. */
    during: Schema.optionalKey(Schema.Literal(true)),
    upTo,
    ran,
    /** `done` once its turn ended well. */
    list: Schema.optionalKey(Schema.Struct({ ...ListLine.fields, done: Schema.optionalKey(Schema.Literal(true)) })),
  }),
  Schema.TaggedStruct('AgentMessage', {
    text: Schema.String,
    /** What it would like to know while it goes on. The text says it too. The next message of a user who saw it is the answer. */
    asks: Schema.optionalKey(Schema.Array(Question)),
    /** When Claude went on without an answer to those, after it had waited for one. */
    wentOn: Schema.optionalKey(Schema.Number),
    /** What the user may want to say to the question at its end, once the turn is over. Gone when they want to say nothing. */
    replies: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The question itself, which the user has said yes to before. Only beside `replies`. */
    always: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('Reasoning', { text: Schema.String }),
  Schema.TaggedStruct('Command', {
    command: Schema.String,
    /** What the agent says it is for. Codex and older steps have none. */
    says: Schema.optionalKey(Schema.String),
    output: Schema.String,
    /** Where it began, when that wasn't the folder that the agent works in. */
    cwd: Schema.optionalKey(Schema.String),
    /** Set on one that failed by what it printed, though its shell said that it went well. */
    wrong: Schema.optionalKey(Wrong),
  }),
  /** The project's check command, which the app ran after a turn. `completed` when it passed. */
  Schema.TaggedStruct('Check', { command: Schema.String, output: Schema.String }),
  Schema.TaggedStruct('FileChange', { changes: Schema.Array(FileChange) }),
  Schema.TaggedStruct('Tool', {
    name: Schema.String,
    input: Schema.String,
    output: Schema.String,
    /** What the agent saw. The oldest ones of a chat are deleted. */
    images: Schema.optionalKey(Schema.Array(ImageId)),
  }),
  /** Runs for as long as its turn. */
  Schema.TaggedStruct('Plan', { steps: Schema.Array(PlanStep) }),
  /** An agent that the agent has started. The steps are one line each, the newest last. */
  Schema.TaggedStruct('Subagent', {
    name: Schema.String,
    prompt: Schema.String,
    steps: Schema.Array(Schema.String),
    result: Schema.String,
    /** Only when it wasn't the chat's. */
    model: Schema.optionalKey(Schema.String),
    /** What to stop it by, while it runs. */
    task: Schema.optionalKey(Schema.String),
    /** When it began with what it does now, while it runs. Only from agents that give one more work later. */
    since: Schema.optionalKey(Schema.Number),
  }),
  /** Many agents that a script of the agent's has started. */
  Schema.TaggedStruct('Workflow', {
    name: Schema.String,
    /** What to stop it by, while it runs. */
    task: Schema.optionalKey(Schema.String),
    phases: Schema.Array(WorkflowPhase),
    /** Why the script itself broke. */
    error: Schema.optionalKey(Schema.String),
  }),
  /** What the agent wants to do, in Markdown, for the user to agree with. */
  Schema.TaggedStruct('Proposal', { text: Schema.String }),
  /** To an agent's questions. Null for one that was skipped. */
  Schema.TaggedStruct('Answers', {
    answers: Schema.Array(Schema.Struct({ question: Schema.String, answer: Schema.NullOr(Schema.String) })),
    /** Set when it was typed in the message box, so it may answer more than these. */
    typed: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct('Notice', {
    text: Schema.String,
    obstacle: Schema.optionalKey(Obstacle),
    /** Set when the user should also hear about it elsewhere. */
    news: Schema.optionalKey(Schema.Literal(true)),
    /** Set on news of what the app or the agent couldn't do, so that nothing goes on without the user. */
    waits: Schema.optionalKey(Schema.Literal(true)),
    /** The pull request whose news waits until the user says that the agent goes on. */
    newsOf: Schema.optionalKey(Schema.Int),
    /** The pull request that is no longer looked after, as it is over. The agent hears of it with the next message. */
    over: Schema.optionalKey(
      Schema.Struct({ number: Schema.Int, branch: Schema.String, state: Schema.Literals(['merged', 'closed']) }),
    ),
    /** The command that it tells the end of, when its agent doesn't hear of that. */
    ended: Schema.optionalKey(ItemId),
    /** The chat that it tells of. */
    chat: Schema.optionalKey(ThreadId),
    /** Whoever does something from here on. Older notices only say so. */
    joined: Schema.optionalKey(Joined),
    summary: Schema.optionalKey(Summary),
  }),
  /** What a review found, handed over by a tool. A block of them in a message is part of that. */
  Schema.TaggedStruct('Findings', { findings: Schema.Array(Finding) }),
  /** What the agent, asked by the app after a long run, says that its reply left out. Its conversation doesn't have it. */
  Schema.TaggedStruct('LeftOut', { lines: Schema.Array(Schema.String) }),
  /**
   * What some commands of the agent's print on the files from before the request and on those now, as the app ran both.
   * `fails` has why one only fails now.
   */
  Schema.TaggedStruct('Examples', {
    rows: Schema.Array(
      Schema.Struct({
        label: Schema.String,
        before: Schema.String,
        now: Schema.Union([Schema.String, Schema.Struct({ fails: Schema.String })]),
        /** Missing in older ones. */
        command: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  /**
   * What came of a search for a bug in what a long run had changed. Only a `completed` one can have a find. `why` it ended
   * early, unless the user did that.
   */
  Schema.TaggedStruct('BugSearch', { find: Schema.NullOr(BugFind), why: Schema.optionalKey(Schema.String) }),
  /** The agent had the other one review the changes, in `chat`. It runs for as long as that. */
  Schema.TaggedStruct('Reviewed', { by: Provider, chat: ThreadId }),
  /** The Mac slept while the agent was at work, in milliseconds. */
  Schema.TaggedStruct('Slept', { from: Schema.Number, until: Schema.Number }),
  /** A git command of the agent's threw away changes that were in no commit. `paths` can be put back. */
  Schema.TaggedStruct('ThrownAway', { command: Schema.String, paths: Schema.Array(Schema.String) }),
  /** A text that other people got in the user's name, as it is there. */
  Schema.TaggedStruct('Sent', {
    what: Schema.Literals(['issue', 'pull request', 'comment', 'message', 'ticket']),
    /** Not there for a new one. */
    how: Schema.optionalKey(Schema.Literals(['edited', 'scheduled'])),
    /** Such as `shop#412`, or the key of a ticket. */
    on: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    text: Schema.String,
    url: Schema.optionalKey(Schema.String),
  }),
  /** What an agent did that no diff shows. `step` did it. A subagent's or a workflow's isn't in the chat. */
  Schema.TaggedStruct('Did', { deed: Deed, step: Schema.optionalKey(ItemId) }),
  /** The user put the files back as they were before the message `to`. Null: undid an earlier one of these. */
  Schema.TaggedStruct('FilesRestored', {
    to: Schema.NullOr(Schema.String),
    /** That message's id. Older ones don't have it. */
    before: Schema.optionalKey(ItemId),
    /** Set when only what a command threw away was put back. `to` is that command then. */
    thrownAway: Schema.optionalKey(Schema.Literal(true)),
    changes: Schema.Array(PathChange),
    /** What the agent wrote since then outside the repo, which stayed as it was. Older ones don't have it. */
    elsewhere: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  /** The user merged a fork: what was said there comes after this. The changes are in the folder, not committed. */
  Schema.TaggedStruct('Merged', { with: Schema.String, changes: Schema.Array(PathChange), joined: Joined }),
])
export type ItemContent = typeof ItemContent.Type

export const Item = Schema.Struct({
  id: ItemId,
  status: ItemStatus,
  content: ItemContent,
  /** When it began, as `Date.now()`. Old items don't have it. */
  at: Schema.optionalKey(Schema.Number),
  /** The newest item when it last printed something, if that was another one. */
  until: Schema.optionalKey(ItemId),
})
export type Item = typeof Item.Type

export const Decision = Schema.Literals(['accept', 'acceptForSession', 'acceptInProject', 'decline'])
export type Decision = typeof Decision.Type

/** By the id of the question: the labels that were chosen, and what the user wrote. */
export const Answers = Schema.Record(Schema.String, Schema.Array(Schema.String))
export type Answers = typeof Answers.Type
/** No, and what the user said about it. */
export const Refusal = Schema.TaggedStruct('Refusal', { because: Schema.String })
export type Refusal = typeof Refusal.Type
export const isRefusal = Schema.is(Refusal)
/** One text for all of the questions, which only Claude takes. */
export const Words = Schema.TaggedStruct('Words', { text: Schema.String })
export type Words = typeof Words.Type
export const isWords = Schema.is(Words)
/** Yes, but with this in place of the text of a message to others. Only Claude takes it. */
export const Rewritten = Schema.TaggedStruct('Rewritten', { text: Schema.String })
export type Rewritten = typeof Rewritten.Type
export const isRewritten = Schema.is(Rewritten)
/** Nobody was there to answer the questions, which stay open while Claude goes on. */
export const Unanswered = Schema.Literal('unanswered')
/** For questions, anything but answers, words and no answer means that the user skips them. */
export const Answer = Schema.Union([Decision, Refusal, Words, Rewritten, Unanswered, Answers])
export type Answer = typeof Answer.Type
/** What was given to each question. Null when they were skipped, or answered in words. */
export const answersIn = (answer: Answer): Answers | null =>
  typeof answer === 'string' || isRefusal(answer) || isWords(answer) || isRewritten(answer) ? null : answer

/** The subagent that asks, by its task. Without it, it is the agent itself or not known. */
const by = Schema.optionalKey(Schema.String)
/** What an agent waits for the user for. */
export const Approval = Schema.Union([
  Schema.TaggedStruct('Action', {
    id: ApprovalId,
    title: Schema.String,
    /** What there is to know besides `changes`. */
    detail: Schema.String,
    /** What it would change in files. */
    changes: Schema.optionalKey(Schema.Array(FileChange)),
    /** What it would send to others, and all else that the call says. `detail` has both too. */
    message: Schema.optionalKey(
      Schema.Struct({
        about: Schema.String,
        text: Schema.String,
        /** Set when the user can send another text instead. */
        canChange: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
    reason: Schema.NullOr(Schema.String),
    /** What the agent itself says that it is for, which may be wrong. */
    says: Schema.optionalKey(Schema.String),
    options: Schema.Array(Decision),
    /** The step that waits for it, when the transcript has that. */
    item: Schema.optionalKey(ItemId),
    /** What `acceptForSession` allows from then on, when that is known. */
    covers: Schema.optionalKey(Schema.String),
    /** What `acceptInProject` adds to what the project allows. */
    rules: Schema.optionalKey(Schema.Array(Schema.String)),
    by,
  }),
  Schema.TaggedStruct('Questions', {
    id: ApprovalId,
    questions: Schema.Array(Question),
    /** What happens then, as `Date.now()`, unless the user touches it before. After `goOn` it can still be answered. */
    clock: Schema.optionalKey(Schema.Struct({ at: Schema.Number, does: Schema.Literals(['skip', 'goOn']) })),
    by,
  }),
])
export type Approval = typeof Approval.Type
export const askedBy = (name: string) => `Asked by the subagent “${name}”`

/** What a thread's transcript is made of. The first event of every subscription is a `Snapshot`. */
export const ThreadEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', {
    items: Schema.Array(Item),
    approvals: Schema.Array(Approval),
    printed: Schema.Array(Printed),
  }),
  Schema.TaggedStruct('ItemUpserted', { item: Item }),
  Schema.TaggedStruct('ItemDelta', { itemId: ItemId, text: Schema.String }),
  Schema.TaggedStruct('TaskPrinted', { printed: Printed }),
  Schema.TaggedStruct('ApprovalAdded', { approval: Approval }),
  Schema.TaggedStruct('ApprovalChanged', { approval: Approval }),
  Schema.TaggedStruct('ApprovalRemoved', { id: ApprovalId }),
])
export type ThreadEvent = typeof ThreadEvent.Type
