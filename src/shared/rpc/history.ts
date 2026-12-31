import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, Place, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { FileVersion } from './files.ts'
import { ChangedGroup, Commit } from './git.ts'

/** A name that points at a commit, say `main`, `origin/main` or `v1.2`. */
export const Ref = Schema.Struct({ name: Schema.String, kind: Schema.Literals(['branch', 'remote', 'tag']) })
export type Ref = typeof Ref.Type

const about = {
  commit: Commit,
  author: Schema.String,
  /** When it was written, in milliseconds, as `Date.now()`. */
  at: Schema.Number,
}

export const LoggedCommit = Schema.Struct({
  ...about,
  subject: Schema.String,
  refs: Schema.Array(Ref),
  /** Whether no remote has it. Never without a remote. */
  unpushed: Schema.Boolean,
  /** In the history of one file: what that was called then, from the top folder of the repo. */
  path: Schema.NullOr(Schema.String),
})
export type LoggedCommit = typeof LoggedCommit.Type

/** A commit that a text names. */
export const NamedCommit = Schema.Struct({ commit: Commit, at: about.at, subject: Schema.String })
export type NamedCommit = typeof NamedCommit.Type

export const CommitDetails = Schema.Struct({
  ...about,
  email: Schema.String,
  message: Schema.String,
  refs: Schema.Array(Ref),
  unpushed: Schema.Boolean,
  /** Its page on GitHub, null when that doesn't have it. */
  url: Schema.NullOr(Schema.String),
  /** Compared with its first parent. A stash has its new files in a second group. */
  groups: Schema.Array(ChangedGroup),
})
export type CommitDetails = typeof CommitDetails.Type

/** A chat that wrote what is in a commit, and where in it. */
export const Writer = Schema.Struct({ threadId: ThreadId, itemId: ItemId })
export type Writer = typeof Writer.Type

export const Stash = Schema.Struct({
  commit: Commit,
  /** Null when the user didn't give it one. */
  name: Schema.NullOr(Schema.String),
  /** Where it was made. */
  branch: Schema.String,
  at: Schema.Number,
})
export type Stash = typeof Stash.Type

/** Who last changed each line of a file. */
export const Blame = Schema.Struct({
  /** Of the text it is about. */
  version: FileVersion,
  /** `path` is what the file was called then, from the top folder of the repo. */
  commits: Schema.Array(Schema.Struct({ ...about, subject: Schema.String, path: Schema.String })),
  /** For each line its place in `commits`, or -1 when it isn't committed. */
  lines: Schema.Array(Schema.Int),
})
export type Blame = typeof Blame.Type

/** Commits, and what was put away. */
export const HistoryRpc = RpcGroup.make(
  /** A page of the commits up to `tip`, newest first. `path`, relative to the place, limits it to one file, also under older names. */
  Rpc.make('ListCommits', {
    payload: { place: Place, tip: Commit, path: Schema.NullOr(Schema.String), skip: Schema.Int },
    success: Schema.Struct({ commits: Schema.Array(LoggedCommit), more: Schema.Boolean }),
    error: Rejected,
  }),
  Rpc.make('ReadCommit', {
    payload: { place: Place, commit: Commit, isStash: Schema.Boolean },
    success: CommitDetails,
    error: Rejected,
  }),
  /** The commits whose hashes start with these. Those that aren't in the repo are left out. */
  Rpc.make('FindCommits', {
    // Git takes options where these go.
    payload: { place: Place, hashes: Schema.Array(Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/))) },
    success: Schema.Array(NamedCommit),
    error: Rejected,
  }),
  /** The chats of the project that wrote a commit, at most three, as far as their changes tell. */
  Rpc.make('FindWriters', {
    payload: { place: Place, commit: Commit },
    success: Schema.Array(Writer),
    error: Rejected,
  }),
  /** The newest first, now and whenever they change. All worktrees of a repo share them. */
  Rpc.make('WatchStashes', { payload: { place: Place }, success: Schema.Array(Stash), error: Rejected, stream: true }),
  /** Again whenever the file or the branch's commit changes. */
  Rpc.make('WatchBlame', {
    payload: { place: Place, path: Schema.String },
    success: Blame,
    error: Rejected,
    stream: true,
  }),
  /** The text of a file in the last commit, now and after every commit that changes it. Null when it has none. */
  Rpc.make('WatchCommitted', {
    payload: { place: Place, path: Schema.String },
    success: Schema.NullOr(Schema.String),
    error: Rejected,
    stream: true,
  }),
)
