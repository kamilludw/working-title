import { Context, Effect, Schema, type Scope, type Stream } from 'effect'
import {
  type AccountStatus,
  type Answer,
  type Approval,
  type ApprovalId,
  type BackgroundTask,
  type Catalog,
  type ContextFill,
  type Failure,
  type FileChange,
  type Grant,
  type Item,
  type ItemContent,
  ItemId,
  type ItemStatus,
  type Permission,
  type PlanUse,
  type Printed,
  type Provider,
  type QueuedId,
  type Retry,
  type Settings,
  type SideAnswer,
  type SignInStep,
  type Skill,
  type Summary,
  type Timer,
  type TokenUse,
} from '../shared/domain.ts'
import type { Conversation, ConversationId } from '../shared/rpc/bringIn.ts'
import type { NeverRule } from '../shared/rpc/neverRun.ts'
import type { AppAccess } from './appTools/access.ts'
import type { Places } from './bringIn/places.ts'
import type { Env, LoginEnv, ShellAnswer } from './LoginEnv.ts'
import type { Whose } from './worktrees/heldBack.ts'

/** `message` is shown to the user as is. */
export class ProviderError extends Schema.TaggedError<ProviderError>()('ProviderError', {
  message: Schema.String,
  /** The agent no longer has the conversation it was to go on with. */
  isLost: Schema.optionalKey(Schema.Boolean),
  /** The account has no login, or one that no longer works. */
  isSignedOut: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * Without the login shell's environment an agent may look for its conversations in the wrong folder. `login` comes
 * first, as that is what the agent waits for too.
 */
export const orNotRead =
  (login: LoginEnv['Service'], shellAnswer: typeof ShellAnswer.Service) =>
  <A, R>(start: Effect.Effect<A, ProviderError, R>) =>
    Effect.flatMap(Effect.andThen(login, shellAnswer), (answer) =>
      Effect.mapError(start, (error) =>
        error.isLost && answer === 'awaited'
          ? new ProviderError({ message: 'Your login shell has not answered yet. Try again.' })
          : error,
      ),
    )

export interface ShellCommand {
  readonly line: string
  /** Null when the agent doesn't say. */
  readonly cwd: string | null
}

export interface WrittenFile {
  readonly path: string
  readonly deleted?: true
}
/**
 * What a command printed, which files an edit wrote, or what a connector's tool was given and answered. `step`: the item
 * of the chat that did it, null for a subagent's or a workflow's.
 */
export type EndedCall =
  | {
      readonly _tag: 'Command'
      readonly line: string
      readonly output: string
      readonly since: number
      readonly step: ItemId | null
    }
  | { readonly _tag: 'Edit'; readonly files: ReadonlyArray<WrittenFile>; readonly step: ItemId | null }
  | { readonly _tag: 'Tool'; readonly tool: string; readonly input: unknown; readonly output: string }

export type ProviderEvent =
  | { readonly _tag: 'TurnStarted' }
  | {
      readonly _tag: 'TurnEnded'
      readonly failure: Failure | null
      /** Commands that run on after a turn that was stopped or failed. After any other, all that are open do. */
      readonly goesOn?: ReadonlyArray<ItemId>
    }
  /** The agent has read a message that `steer` gave it. One that this isn't said of when the turn ends, it never gets. */
  | { readonly _tag: 'Steered'; readonly id: QueuedId }
  | {
      readonly _tag: 'ItemUpdated'
      readonly item: Item
      /** The images that a tool returned, in base64. */
      readonly seen?: ReadonlyArray<string>
      /** The agent waits by its own choice until then, in milliseconds, or until the item has ended. */
      readonly restsUntil?: number
    }
  /** A command that went on in the background after its result. Its turn, or the app it began in, may be long gone. */
  | {
      readonly _tag: 'CommandEnded'
      readonly itemId: ItemId
      readonly status: ItemStatus
      /** What its output doesn't tell. */
      readonly said: string
    }
  /** It may have written to other people, or elsewhere. Also told of those of subagents and workflows, which have no step of their own. */
  | { readonly _tag: 'CallEnded'; readonly call: EndedCall }
  /** The files in the folder that are no longer as they were when a command began, whoever changed them. */
  | {
      readonly _tag: 'CommandChanged'
      readonly command: ItemId
      readonly changes: ReadonlyArray<FileChange>
    }
  | { readonly _tag: 'ItemDelta'; readonly itemId: ItemId; readonly text: string }
  | {
      readonly _tag: 'ApprovalRequested'
      readonly approval: Approval
      /** Set when it asks to run just this, and the project may allow that. */
      readonly command?: ShellCommand | null
    }
  | { readonly _tag: 'ApprovalResolved'; readonly id: ApprovalId }
  /** The agent goes on from a summary or from nothing, with the shared context that its session began with. */
  | {
      readonly _tag: 'StartedOver'
      /** Whether it reads the shared memory anew. */
      readonly readsMemory: boolean
    }
  | { readonly _tag: 'ContextUsed'; readonly context: ContextFill | null }
  /** Everything the agent has running in the background now. */
  | { readonly _tag: 'BackgroundChanged'; readonly tasks: ReadonlyArray<BackgroundTask> }
  /** The newest line that one of those printed. */
  | { readonly _tag: 'TaskPrinted'; readonly printed: Printed }
  /** What makes the agent go on by itself later. Null for nothing. */
  | { readonly _tag: 'TimerChanged'; readonly timer: Timer | null }
  /** What the user may well write next. Comes after the turn has ended, if at all. */
  | { readonly _tag: 'Guessed'; readonly text: string }
  | {
      readonly _tag: 'TokensUsed'
      /** The agent's name for what `total` is the running total of: a conversation, or a subagent's. */
      readonly conversation: string
      readonly total: TokenUse
      /** How much of the total is new if the app has never heard of the conversation. Null when nobody can tell. */
      readonly first: TokenUse | null
    }
  /** The turn goes on, but only once this is over. */
  /** Null once it got through. */
  | { readonly _tag: 'Retrying'; readonly retry: Retry | null }
  /** The agent itself went to another folder for the rest of the conversation: a worktree, or back from one. */
  | { readonly _tag: 'Moved'; readonly path: string }
  | { readonly _tag: 'Notice'; readonly text: string; readonly summary?: Summary }

/** Begins the line with what waits for the user after a turn without them. */
export const HELD_BACK = 'Held back: '

/** For what an agent says in a way that the app doesn't know yet. Agents update themselves, often before the app does. */
export const missingFrom = (name: string) =>
  `Some of what ${name} said is missing here: this version of Hearthside can’t read it.`

export interface Session {
  /** The provider's own id for the conversation, needed to resume it later. Read it when a turn starts: it can change. */
  readonly providerThreadId: string
  /** Fails when the provider goes away; never ends normally. */
  readonly events: Stream.Stream<ProviderEvent, ProviderError>
  /** Completes once the provider accepted the turn. `before` tells the agent what the user didn't write. */
  readonly sendTurn: (
    text: string,
    settings: Settings,
    before: ReadonlyArray<string>,
    /** Paths of image files that belong to the message. */
    images?: ReadonlyArray<string>,
    /** Whether the agent may only propose what to do. */
    planning?: boolean,
    /** What a `Cut` can name the message by later. */
    id?: ItemId,
    /** Whether the user wrote and sent it, so that a word in it can ask for something. Not what goes by itself. */
    isOwn?: boolean,
    /** Whether nobody is there to answer: the agent judges for itself, and what reaches others waits. Only Claude can. */
    isAlone?: boolean,
  ) => Effect.Effect<void, ProviderError>
  /** Gives a message to the turn that runs, which goes on. Fails when the agent can't take it now, and then never gets it. */
  readonly steer: (id: QueuedId, text: string, images: ReadonlyArray<string>) => Effect.Effect<void, ProviderError>
  /** Stops the turn. If the provider accepted a turn but has not started it yet, stops it as soon as it starts. */
  readonly interrupt: Effect.Effect<void, ProviderError>
  readonly respond: (id: ApprovalId, answer: Answer) => Effect.Effect<void, ProviderError>
  readonly stopTask: (id: string) => Effect.Effect<void, ProviderError>
  /**
   * Answers from what the agent knows, also while it works, and leaves nothing in the conversation. `earlier`: what was
   * asked so before, oldest first.
   */
  readonly askSide: (question: string, earlier: ReadonlyArray<SideAnswer>) => Effect.Effect<string, ProviderError>
  /** Whether something would be lost with the session between two turns: a command or a timer the agent left running. */
  readonly isNeeded: Effect.Effect<boolean>
  /**
   * Whether something it left running is likely to end and wake it, so not a server. False when nobody can tell. Only
   * from agents that wake for that.
   */
  readonly isAwaiting?: Effect.Effect<boolean>
  /** As the driver's, for an agent that would have to be started for that one. */
  readonly usage?: Effect.Effect<PlanUse, ProviderError>
}

/** The folder where an added account's agent keeps its login, settings and conversations. Null: the user's own. */
export type Home = string | null

export type NeverRules = Effect.Effect<ReadonlyArray<NeverRule>>
export const NO_RULES: NeverRules = Effect.succeed([])

export type AroundCommand = (command: string) => Effect.Effect<Effect.Effect<void> | null>

export interface SessionConfig {
  readonly cwd: string
  /** Whose the code there is. Unless it is the user's own, nothing of it may run by itself. */
  readonly whose: Whose
  readonly home: Home
  readonly resume: string | null
  /** Whether that conversation was held in the folder of another project. */
  readonly isFromElsewhere?: boolean
  /** For an agent that would otherwise pay for a name of its own. */
  readonly title: string
  readonly permission: Permission
  readonly grants: ReadonlyArray<Grant>
  /** What it may never run, whatever the permission says. Asked before each command, as the user can change them any time. */
  readonly neverRules?: NeverRules
  /** Where the chat works by now: it can move while its agent goes on. */
  readonly where?: Effect.Effect<string>
  /**
   * What each command line waits for before it runs. The answer is what to do once it is over, or null for nothing. Only
   * from agents that tell of both.
   */
  readonly aroundCommand?: AroundCommand
  /** What it is told again whenever its conversation was shortened to a summary. Empty for nothing. */
  readonly reminder?: Effect.Effect<string>
  /** Variables for this folder and chat only. */
  readonly env?: Env
  /** The app's own tools. Null when it has none. */
  readonly tools: AppAccess | null
}

/** A step of a conversation, to be taken once more. */
export interface AgainConfig extends Pick<SessionConfig, 'cwd' | 'whose' | 'home' | 'grants' | 'title' | 'tools'> {
  readonly providerThreadId: string
  readonly step: ItemId
  readonly settings: Settings
}

export interface AloneConfig {
  readonly cwd: string
  /** The folder that `cwd` is a copy of. Only there does direnv load an `.envrc` that the user has allowed. */
  readonly project: string
  /** For temporary files. Claude has its own place for them, in `/tmp`. */
  readonly scratch: string
  /** For what it runs. */
  readonly env: Env
  readonly home: Home
  readonly neverRules: NeverRules
}

/** Something to write that belongs to no conversation. */
export interface DraftRequest {
  readonly instructions: string
  readonly text: string
  readonly settings: Settings
}

/** A conversation as an agent tells of it. */
export type Kept = Omit<Conversation, 'removed' | 'wentOn'>

/** One of those to look in. */
export interface Sought extends Pick<Kept, 'at' | 'id'> {
  /** Its title and its project's name. They count too. */
  readonly names: string
}
/** What was said in a conversation that has some of the words, and which. Nothing when only its names have them. */
export interface Heard {
  readonly text: string
  readonly words: ReadonlyArray<string>
}
export interface Found {
  /** In the order in which they were given. */
  readonly found: ReadonlyArray<Heard & { readonly id: ConversationId }>
  /** Whether there may be others that nobody looked for. */
  readonly cut: boolean
  /** Whether some are still being read. */
  readonly reading: boolean
}

/** The agent's copy of a conversation that began outside the app. */
export interface Adopted {
  readonly providerThreadId: string
  /** Where it goes on. */
  readonly cwd: string
  readonly title: string
  /** What there is to show of it. */
  readonly items: ReadonlyArray<Item>
}

/** A place in one of the app's own conversations: just before a message. */
export const Cut = Schema.Struct({
  providerThreadId: Schema.String,
  message: ItemId,
  /** The first thing that the agent did for it, if anything. */
  reply: Schema.NullOr(ItemId),
})
export type Cut = typeof Cut.Type

/** One of the agents' own commands, which are offered too. A skill with that name comes before it. */
export const COMPACT: Skill = { name: 'compact', description: 'Shorten this chat to free up space' }

/** Claude's own too. For the others `Threads` does it, as a new conversation takes a new session. */
export const CLEAR: Skill = { name: 'clear', description: 'Start afresh: the agent forgets the messages above' }
export const isClearing = (text: string) => /^\/clear(\s|$)/.test(text)

export interface ProviderDriver {
  /** The session, and any process behind it that nothing else uses, lives as long as the scope. */
  readonly start: (config: SessionConfig) => Effect.Effect<Session, ProviderError, Scope.Scope>
  /**
   * A conversation that nobody sees and nobody keeps. The agent reads and runs what it likes, but writes only in `cwd`
   * and `scratch`, and has no network, no helpers and none of the user's servers. Whatever it still asks for is to be declined.
   */
  readonly startAlone: (config: AloneConfig) => Effect.Effect<Session, ProviderError, Scope.Scope>
  /**
   * What the agent does now where it once took a step, asked four times, with today's instructions and memory. None of it
   * runs, and the conversation never knows. Only Claude can go back to a step.
   */
  readonly askAgain?: (config: AgainConfig) => Effect.Effect<ReadonlyArray<ItemContent>, ProviderError>
  /** The models the user can pick in a project. Slow: it may have to start the agent. */
  readonly models: (cwd: string, home: Home) => Effect.Effect<Catalog, ProviderError>
  /** The skills that are installed for a project, and `COMPACT`. Slow too. */
  readonly skills: (cwd: string, home: Home) => Effect.Effect<ReadonlyArray<Skill>, ProviderError>
  /** Asks once. The agent has no tools, may do nothing, doesn't see the project, and keeps nothing. */
  readonly draft: (request: DraftRequest, home: Home) => Effect.Effect<string, ProviderError>
  /** What the agent kept of conversations that began outside the app, in any folder, newest first. */
  readonly conversations: (home: Home) => Effect.Effect<ReadonlyArray<Kept>, ProviderError>
  /**
   * Which of those, newest first, have every word in what was said or in their names. Tells again as it reads more.
   * Without words it only gets ready.
   */
  readonly search: (
    words: ReadonlyArray<string>,
    among: ReadonlyArray<Sought>,
    home: Home,
  ) => Stream.Stream<Found, ProviderError>
  /** Copies one of those to go on with, if it is from these places. The original stays as it is, and may be in use. */
  readonly adopt: (id: ConversationId, places: Places, home: Home) => Effect.Effect<Adopted, ProviderError>
  /** Copies what came before a cut, and gives the agent's id for the copy. Another chat may be busy with the original. */
  readonly copyUpTo: (cut: Cut, cwd: string, home: Home) => Effect.Effect<string, ProviderError>
  /** Deletes a conversation that the app itself began. */
  readonly forget?: (providerThreadId: string, home: Home) => Effect.Effect<void, ProviderError>
  /** Keeps the agent from deleting those of these conversations that were quiet since then. */
  readonly keep?: (
    providerThreadIds: ReadonlyArray<string>,
    quietSince: number,
    home: Home,
  ) => Effect.Effect<void, ProviderError>
  readonly status: (home: Home) => Effect.Effect<AccountStatus, ProviderError>
  /** Without limits when the account has no plan with any. Costs nothing, but may have to start the agent. */
  readonly usage: (home: Home) => Effect.Effect<PlanUse, ProviderError>
  /** Uses a reset that the account has saved, for good. When it fails, nobody knows whether it did. */
  readonly useReset?: (attempt: ResetAttempt, home: Home) => Effect.Effect<ResetOutcome, ProviderError>
  /**
   * Runs the agent's own sign-in, which opens the browser, until the agent is done with it. Never with the user's own
   * home: Codex starts by signing out. `codes` are what the browser may tell the user to paste.
   */
  readonly signIn: (home: string, codes: Stream.Stream<string>) => Stream.Stream<SignInStep, ProviderError>
  readonly signOut: (home: string) => Effect.Effect<void, ProviderError>
}

/** The same `key` never uses a second one. `creditId`: null lets the agent pick. */
export const ResetAttempt = Schema.Struct({ key: Schema.String, creditId: Schema.NullOr(Schema.String) })
export type ResetAttempt = typeof ResetAttempt.Type
/** `alreadyRedeemed`: an earlier try with this key did it. */
export const ResetOutcome = Schema.Literals(['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'])
export type ResetOutcome = typeof ResetOutcome.Type

export class Drivers extends Context.Service<Drivers, Readonly<Record<Provider, ProviderDriver>>>()(
  'hearthside/backend/Drivers',
) {}
