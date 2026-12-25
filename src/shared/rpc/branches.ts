import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Commit, Said, WayBack } from './git.ts'

export const Branch = Schema.Struct({
  /** `main`, or `origin/main` when it is only on a server. */
  name: Schema.String,
  isRemote: Schema.Boolean,
  commit: Commit,
  /** When it was last committed to or switched to here, in milliseconds. */
  at: Schema.Number,
  /** The folder that has it checked out, if any. `gone` when that no longer exists. */
  worktree: Schema.NullOr(Schema.Struct({ path: Schema.String, gone: Schema.Boolean })),
  /** The one that work ends up in. */
  isDefault: Schema.Boolean,
})
export type Branch = typeof Branch.Type

/** Where a new branch starts. */
export const Start = Schema.Union([
  Schema.TaggedStruct('Here', {}),
  Schema.TaggedStruct('At', { commit: Commit }),
  /** Named as in `Distance`. Fetched first when it is on a server. */
  Schema.TaggedStruct('Base', { name: Schema.String }),
])
export type Start = typeof Start.Type

/** `tip` is the commit the user saw as the last one: when there is another by now, nothing happens. */
export const BranchAction = Schema.Union([
  /** With `stash`, changes in the way are stashed first. */
  Schema.TaggedStruct('Switch', { name: Schema.String, isRemote: Schema.Boolean, stash: Schema.Boolean }),
  Schema.TaggedStruct('NewBranch', { name: Schema.String, start: Start, stash: Schema.Boolean }),
  Schema.TaggedStruct('RenameBranch', { name: Schema.String, to: Schema.String }),
  Schema.TaggedStruct('DeleteBranch', { name: Schema.String, commit: Commit }),
  /** Replaces `seen` on the server with `tip`. */
  Schema.TaggedStruct('ForcePush', { branch: Schema.String, tip: Commit, seen: Commit }),
  Schema.TaggedStruct('Revert', { commit: Commit }),
  Schema.TaggedStruct('CherryPick', { commit: Commit }),
  /** Moves the branch there. What the later commits did is staged. */
  Schema.TaggedStruct('Reset', { commit: Commit, tip: Commit }),
  /** Makes one of all commits from `oldest` to `tip`. */
  Schema.TaggedStruct('Squash', { oldest: Commit, tip: Commit, message: Schema.String }),
  Schema.TaggedStruct('GoBack', { way: WayBack }),
])
export type BranchAction = typeof BranchAction.Type

export const BranchEvent = Schema.Union([
  Said,
  /** Nothing happened: git would have to overwrite these files, which have changes. */
  Schema.TaggedStruct('Blocked', { paths: Schema.Array(Schema.String) }),
  Schema.TaggedStruct('Done', { way: Schema.NullOr(WayBack) }),
])
export type BranchEvent = typeof BranchEvent.Type

export const NamedCommit = Schema.Struct({ commit: Commit, subject: Schema.String })
export type NamedCommit = typeof NamedCommit.Type

/** What a forced push would do. */
export const Replaced = Schema.Struct({
  branch: Schema.String,
  /** The branch on the server, as `origin/feature`. */
  from: Schema.String,
  tip: Commit,
  seen: Commit,
  /** What only the server has, newest first. */
  commits: Schema.Array(NamedCommit),
  /** How many more there are than `commits`. */
  unlisted: Schema.Number,
})
export type Replaced = typeof Replaced.Type

/** Commits that a branch has after some commit, and how many of them are on a server. */
export const Later = Schema.Struct({ all: Schema.Number, pushed: Schema.Number })
export type Later = typeof Later.Type

export const UnpushedCommit = Schema.Struct({ ...NamedCommit.fields, message: Schema.String })
export type UnpushedCommit = typeof UnpushedCommit.Type

/** Branches, and what moves them. */
export const BranchRpc = RpcGroup.make(
  /** The one used last comes first. A branch that is here and on a server is only there once. */
  Rpc.make('ListBranches', { payload: { place: Place }, success: Schema.Array(Branch), error: Rejected }),
  /** How many commits of a branch are not in the main one, and how many of those nothing else has. */
  Rpc.make('InspectBranch', {
    payload: { place: Place, name: Schema.String },
    success: Schema.Struct({ unmerged: Schema.Number, alone: Schema.Number }),
    error: Rejected,
  }),
  /** The commit that a part of a hash stands for, or null. */
  Rpc.make('FindCommit', {
    payload: { place: Place, hash: Schema.String },
    success: Schema.NullOr(Commit),
    error: Rejected,
  }),
  /** How many commits the branch `tip` has after this one, and how many of those are on a server. Null when it isn't in it. */
  Rpc.make('CountLater', {
    payload: { place: Place, commit: Commit, tip: Commit },
    success: Schema.NullOr(Later),
    error: Rejected,
  }),
  /** The last commits, newest first, until one that is pushed or a merge. */
  Rpc.make('ListUnpushed', {
    payload: { place: Place, tip: Commit },
    success: Schema.Array(UnpushedCommit),
    error: Rejected,
  }),
  /** Fails when there is no reason to force a push. */
  Rpc.make('ReadReplaced', { payload: { place: Place }, success: Replaced, error: Rejected }),
  /** Closing it stops git and its hooks. */
  Rpc.make('RunBranchAction', {
    payload: { place: Place, action: BranchAction },
    success: BranchEvent,
    error: Rejected,
    stream: true,
  }),
)
