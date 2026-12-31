import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place, ProjectId, Thread, ThreadId } from '../domain.ts'
import { GitHubError } from '../pullRequest.ts'
import { Rejected } from '../rejected.ts'
import { DiffSize } from './git.ts'

/** What a folder has checked out. */
export const Head = Schema.Union([
  Schema.TaggedStruct('Branch', { name: Schema.String }),
  /** `rebasing`: the branch that a rebase, which has stopped, is about. */
  Schema.TaggedStruct('Detached', { commit: Schema.String, rebasing: Schema.optionalKey(Schema.String) }),
  /** Not the top folder of a git checkout. */
  Schema.TaggedStruct('NoRepo', {}),
  /** There is no such folder. */
  Schema.TaggedStruct('Gone', {}),
])
export type Head = typeof Head.Type
/** The branch that the work in a folder is on, also while that is rebased. To act on it, it has to be checked out. */
export const branchIn = (head: Head | null) => {
  if (head?._tag === 'Branch') return head.name
  return head?._tag === 'Detached' ? (head.rebasing ?? null) : null
}
/** The branch in the folder of a chat, or once that is gone the one that its worktree had, as far as it was `kept`. */
export const lastBranch = (head: Head | null, kept: string | undefined) =>
  head?._tag === 'Gone' ? (kept ?? null) : branchIn(head)

/** A worktree that is being made for a thread. */
export const Making = Schema.Struct({
  threadId: ThreadId,
  branch: Schema.String,
  step: Schema.Literals(['Fetching', 'Checking out', 'Copying files', 'Setting up']),
  /** Null until there is a folder. */
  path: Schema.NullOr(Schema.String),
})
export type Making = typeof Making.Type
/** The steps that can take long: copying, and a command of the user's, such as a hook, which may never end. */
export const mayHang = ({ step }: Making) => step !== 'Fetching'

export const Folders = Schema.Struct({
  /** By path, for the folder of every project and thread. */
  heads: Schema.Record(Schema.String, Head),
  making: Schema.Array(Making),
})
export type Folders = typeof Folders.Type

export const ListedWorktree = Schema.Struct({
  /** Also what names it in requests: the backend only accepts one that git lists for the project. */
  path: Schema.String,
  /** Null when it has a commit checked out instead. */
  branch: Schema.NullOr(Schema.String),
  /** The branch that a rebase, which has stopped, is about. It isn't checked out, so it only tells what this is. */
  rebasing: Schema.NullOr(Schema.String),
  commit: Schema.String,
  /** In milliseconds, as `Date.now()`. Null when unknown. */
  usedAt: Schema.NullOr(Schema.Number),
  gone: Schema.Boolean,
  /** Why it can't be removed, or null. `parent`: it has another worktree or project inside. */
  fixed: Schema.NullOr(Schema.Literals(['main', 'project', 'parent', 'locked'])),
})
export type ListedWorktree = typeof ListedWorktree.Type

/** What only exists in a worktree, and goes with it. */
export const Loss = Schema.Struct({
  /** Files that are changed or new. */
  files: Schema.Number,
  /** Commits on no branch or tag. */
  commits: Schema.Number,
  /** Repos inside with work of their own: submodules, and those that git doesn't know. */
  repositories: Schema.Number,
})
export type Loss = typeof Loss.Type

/** From so many on, there may be more. */
export const MOST_OWN = 100
/** One file more stands for any number. */
export const MOST_COUNTED = 1_000
/** What git ignores in a worktree and only that has. */
export const OwnIgnored = Schema.Struct({
  /** A folder has a slash at its end. */
  path: Schema.String,
  /** How many files the project's folder doesn't have with the same content. 0 when it can't be read. */
  files: Schema.Number,
  /** Whether there is a repo inside. */
  repo: Schema.Boolean,
})
export type OwnIgnored = typeof OwnIgnored.Type

export const WorktreeState = Schema.Struct({
  loss: Loss,
  /** Against the default branch, null without one. */
  ahead: Schema.NullOr(Schema.Number),
  behind: Schema.NullOr(Schema.Number),
  /** Whether the default branch, or the one it started from, has the work of its branch, also when that was squashed. */
  merged: Schema.Boolean,
  /** Commits that no server is known to have, 0 once merged. Null without a server. */
  unpushed: Schema.NullOr(Schema.Number),
  /** When its last commit was made, in milliseconds. */
  committedAt: Schema.NullOr(Schema.Number),
  /** But for what a tool makes again. Null when it can't be told. */
  ignored: Schema.NullOr(Schema.Array(OwnIgnored)),
})
export type WorktreeState = typeof WorktreeState.Type

/** Which worktrees have ports of their own. */
export const WorktreePorts = Schema.Struct({
  /** The projects that want that. */
  projects: Schema.Array(Schema.String),
  /** By folder, the first of its block. */
  ports: Schema.Record(Schema.String, Schema.Number),
})
export type WorktreePorts = typeof WorktreePorts.Type

/** Where work on a ticket has begun. */
export const TicketPlace = Schema.Struct({
  key: Schema.String,
  branch: Schema.String,
  /** The folder that has the branch, which may be the project's own. Null when it is open nowhere. */
  path: Schema.NullOr(Schema.String),
})
export type TicketPlace = typeof TicketPlace.Type

/** A file of the branch that starts commands with an agent, somebody else's, and git's hash of what is in it. */
export const HeldBack = Schema.Struct({ path: Schema.String, version: Schema.String })
export type HeldBack = typeof HeldBack.Type

const ofWorktree = { projectId: ProjectId, path: Schema.String }

/** Folders with their own checkout of a project's repo, and which of them a thread works in. */
export const WorktreesRpc = RpcGroup.make(
  Rpc.make('WatchFolders', { success: Folders, stream: true }),
  /** The one used last comes first. Empty outside a repo. */
  Rpc.make('ListWorktrees', {
    payload: { projectId: ProjectId },
    success: Schema.Array(ListedWorktree),
    error: Rejected,
  }),
  /** Looks at one, or at all when `path` is null, and tells about each as soon as it knows. `state` is null when it can't be read. */
  Rpc.make('InspectWorktrees', {
    payload: { projectId: ProjectId, path: Schema.NullOr(Schema.String) },
    success: Schema.Struct({ path: Schema.String, state: Schema.NullOr(WorktreeState) }),
    error: Rejected,
    stream: true,
  }),
  /** For each ticket that has a branch here with work to go on with, the place used last. */
  Rpc.make('FindTickets', {
    payload: { projectId: ProjectId, keys: Schema.Array(Schema.String) },
    success: Schema.Array(TicketPlace),
    error: Rejected,
  }),
  /** The bytes it takes on the disk. */
  Rpc.make('MeasureWorktree', { payload: ofWorktree, success: Schema.Number, error: Rejected }),
  /**
   * For a thread without a conversation. Goes on in the background; `WatchFolders` tells how far it is. A new branch
   * starts at the last commit of the folder that the thread `from` works in, for a fork with its files as they were then,
   * at the branch `base`, named as in `ListBranches`, or else at the default branch.
   *
   * With the thread itself as `from`, one with a conversation goes on with it, from the last commit of its folder. One
   * without starts from the files that `HasStart` tells of, if there are any.
   */
  Rpc.make('CreateWorktree', {
    payload: {
      threadId: ThreadId,
      branch: Schema.String,
      from: Schema.optionalKey(ThreadId),
      base: Schema.optionalKey(Schema.String),
    },
    error: Rejected,
  }),
  /** Whether a thread from an earlier message has the files from before that. */
  Rpc.make('HasStart', { payload: { threadId: ThreadId }, success: Schema.Boolean, error: Rejected }),
  /** Ends the checkout, the copying or the setup of the worktree that is being made. If there is a folder the thread gets it, but what is queued waits. */
  Rpc.make('StopWorktree', { payload: { threadId: ThreadId } }),
  /** Lets a thread work in another folder: a worktree, or the project's when `path` is null. */
  Rpc.make('MoveThread', { payload: { threadId: ThreadId, path: Schema.NullOr(Schema.String) }, error: Rejected }),
  /**
   * Makes a thread for a pull request, in a worktree with its latest commit: the one that has its branch already, or
   * else a new one. That goes on in the background, as with `CreateWorktree`.
   */
  Rpc.make('ReviewPullRequest', {
    payload: { projectId: ProjectId, number: Schema.Int },
    success: Schema.Struct({
      thread: Thread,
      author: Schema.String,
      url: Schema.String,
      /** What to compare it with there, such as `origin/main`. */
      base: Schema.String,
      size: DiffSize,
    }),
    error: Schema.Union([Rejected, GitHubError]),
  }),
  /**
   * Brings the latest commit of a pull request to the place that has its branch. Refused when that would lose something
   * of the user's.
   */
  Rpc.make('CatchUp', {
    payload: { place: Place, number: Schema.Int },
    error: Schema.Union([Rejected, GitHubError]),
  }),
  /**
   * In a worktree, or in the project's folder without a `path`. `aside`: to ask another agent something, which says
   * nothing about what the user works with. `like`: the chat whose agent, model and permission it gets, not the newest's.
   */
  Rpc.make('CreateThread', {
    payload: {
      projectId: ProjectId,
      path: Schema.optional(Schema.NullOr(Schema.String)),
      aside: Schema.optional(Schema.Boolean),
      like: Schema.optional(ThreadId),
    },
    success: Thread,
    error: Rejected,
  }),
  /** Why a merged one with nothing to lose has to stay while nobody watches: it was used lately, for example. Null when it can go. */
  Rpc.make('WhyStays', { payload: ofWorktree, success: Schema.NullOr(Schema.String), error: Rejected }),
  /**
   * `losing` is what the user agreed to lose. When there is anything else to lose by now, nothing happens. `unwatched`:
   * nor when it isn't merged, or `WhyStays` has a reason by now.
   */
  Rpc.make('RemoveWorktree', {
    payload: {
      ...ofWorktree,
      losing: Loss,
      deleteBranch: Schema.Boolean,
      unwatched: Schema.optionalKey(Schema.Literal(true)),
    },
    error: Rejected,
  }),
  /** The command that prepares every new worktree. Null when there is none. */
  Rpc.make('ReadSetup', { payload: { projectId: ProjectId }, success: Schema.NullOr(Schema.String), error: Rejected }),
  Rpc.make('SetSetup', { payload: { projectId: ProjectId, command: Schema.String }, error: Rejected }),
  /** What keeps an agent there from using the project's settings, instructions and skills. */
  Rpc.make('ListHeldBack', { payload: { place: Place }, success: Schema.Array(HeldBack), error: Rejected }),
  /** Uses them, for just these versions. */
  Rpc.make('AgreeTo', { payload: { place: Place, files: Schema.Array(HeldBack) }, error: Rejected }),
  Rpc.make('WatchPorts', { success: WorktreePorts, stream: true }),
  Rpc.make('SetPorts', { payload: { projectId: ProjectId, on: Schema.Boolean }, error: Rejected }),
)
