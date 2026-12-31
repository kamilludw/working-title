import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, Place, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** The full hash of a commit. */
export const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)).pipe(Schema.brand('Commit'))
export type Commit = typeof Commit.Type

/** What a change is a change from. */
export const Comparison = Schema.Union([
  /** What a commit would take: from the last commit to what is staged. */
  Schema.TaggedStruct('Staged', {}),
  /** From what is staged to the files. */
  Schema.TaggedStruct('Unstaged', {}),
  /** From where the branch started to the files. */
  Schema.TaggedStruct('SinceBase', { commit: Commit }),
  /** From what was kept before one of a chat's messages to the files. */
  Schema.TaggedStruct('SinceMessage', { commit: Commit }),
  /** What one commit did. `parent` is null for the first one of all. */
  Schema.TaggedStruct('InCommit', { commit: Commit, parent: Schema.NullOr(Commit) }),
])
export type Comparison = typeof Comparison.Type
/** Whether one side is the file as it is now. */
export const endsInFiles = ({ _tag }: Comparison) =>
  _tag === 'Unstaged' || _tag === 'SinceBase' || _tag === 'SinceMessage'

/** Paths are relative to the top folder of the repo. */
export const ChangedFile = Schema.Struct({
  path: Schema.String,
  /** What it was called before. */
  from: Schema.NullOr(Schema.String),
  status: Schema.Literals(['added', 'modified', 'deleted', 'renamed', 'untracked', 'conflicted']),
  submodule: Schema.Boolean,
  /** How many lines. Null when git doesn't count them, as in a binary file. */
  lines: Schema.NullOr(Schema.Struct({ added: Schema.Number, removed: Schema.Number })),
})
export type ChangedFile = typeof ChangedFile.Type

export const ChangedGroup = Schema.Struct({
  comparison: Comparison,
  files: Schema.Array(ChangedFile),
  /** How many more there are than `files`. */
  unlisted: Schema.Number,
})
export type ChangedGroup = typeof ChangedGroup.Type

/** What git doesn't tell of untracked files, such as their lines, the app only finds out for up to this many. */
export const MAX_COUNTED = 300
/** `lines` is null when not all were counted, or none could be. */
export const DiffTotals = Schema.Struct({ files: Schema.Number, lines: ChangedFile.fields.lines })
export type DiffTotals = typeof DiffTotals.Type
/** Whether the lines of all files were counted, as far as they have any. */
export const isCounted = (groups: ReadonlyArray<ChangedGroup>) =>
  groups.every(({ unlisted }) => unlisted === 0) &&
  groups.flatMap(({ files }) => files).filter(({ status }) => status === 'untracked').length <= MAX_COUNTED
export const totalOf = (groups: ReadonlyArray<ChangedGroup>): DiffTotals => {
  const listed = groups.flatMap(({ files }) => files)
  const unlisted = groups.reduce((sum, group) => sum + group.unlisted, 0)
  const counted = listed.flatMap(({ lines }) => lines ?? [])
  const sum = (of: 'added' | 'removed') => counted.reduce((all, lines) => all + lines[of], 0)
  return {
    files: listed.length + unlisted,
    lines: isCounted(groups) && counted.length > 0 ? { added: sum('added'), removed: sum('removed') } : null,
  }
}

/** How much there is to read. A file that is binary or too large to count has no lines. */
export const DiffSize = Schema.Struct({ files: Schema.Number, lines: Schema.Number })
export type DiffSize = typeof DiffSize.Type
/** A file with changes that are staged and others that aren't is one file. */
export const diffSizeOf = (groups: ReadonlyArray<Pick<ChangedGroup, 'files' | 'unlisted'>>): DiffSize => {
  const listed = groups.flatMap(({ files }) => files)
  return {
    files: new Set(listed.map(({ path }) => path)).size + groups.reduce((sum, { unlisted }) => sum + unlisted, 0),
    lines: listed.reduce((sum, { lines }) => sum + (lines ? lines.added + lines.removed : 0), 0),
  }
}

/** Which request a review goes on from: the files are kept as they were at that message, or are what it names. */
export const ReviewStart = Schema.Union([
  Schema.TaggedStruct('Message', { id: ItemId }),
  /** Often cut short. */
  Schema.TaggedStruct('Snapshot', { commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/)) }),
])
export type ReviewStart = typeof ReviewStart.Type
export const SinceReview = Schema.Union([
  Schema.TaggedStruct('Same', {}),
  /** `at` is when the first snapshot was made: before its request was sent. Null for an old one. */
  Schema.TaggedStruct('New', { from: Commit, to: Commit, at: Schema.NullOr(Schema.Number), size: DiffSize }),
  /** When the first snapshot is gone, or work of others came to the branch since. */
  Schema.TaggedStruct('Unsure', {}),
])
export type SinceReview = typeof SinceReview.Type

/** How many commits a branch and another one don't share. */
export const Distance = Schema.Struct({ from: Schema.String, ahead: Schema.Number, behind: Schema.Number })
export type Distance = typeof Distance.Type

/** Something that git began and that waits for the user, whoever began it. */
export const Stopped = Schema.Struct({
  /** `apply` is for changes that were put on the files by themselves, as from a stash: git can't continue or abort that. */
  kind: Schema.Literals(['merge', 'rebase', 'cherryPick', 'revert', 'apply']),
  /** What the user knows the two sides of a conflict as. The first is what git calls ours: in a rebase that is the base. */
  current: Schema.String,
  incoming: Schema.String,
  /** The commit it is at, except in a merge. */
  commit: Schema.NullOr(Schema.Struct({ name: Schema.String, subject: Schema.String })),
  /** How far a rebase is. */
  step: Schema.NullOr(Schema.Struct({ at: Schema.Number, of: Schema.Number })),
})
export type Stopped = typeof Stopped.Type
export const ConflictSide = Schema.Literals(['current', 'incoming'])
export type ConflictSide = typeof ConflictSide.Type

export const Repository = Schema.TaggedStruct('Repository', {
  /** Null when a commit is checked out instead. */
  branch: Schema.NullOr(Schema.String),
  /** Null before the first one. */
  commit: Schema.NullOr(Commit),
  /** The message of that commit. */
  message: Schema.String,
  /** Null when the branch isn't on a server, or no longer. */
  upstream: Schema.NullOr(
    Schema.Struct({
      ...Distance.fields,
      /** Whether the branch was where that is now, so that what only that has was replaced here, as by an amend. */
      replaced: Schema.Boolean,
    }),
  ),
  /** How many commits a push would bring. Null when it can't, or when the branch was deleted there: then it is done. */
  unpushed: Schema.NullOr(Schema.Number),
  /** What the branch is meant for, null when there is nothing like it. */
  base: Schema.NullOr(Distance),
  stopped: Schema.NullOr(Stopped),
  /** The files that git waits for, also those that aren't in `groups`. */
  conflicts: Schema.Array(Schema.String),
  /** From the top folder of the repo to the folder of the place: empty, or ends with a slash. */
  prefix: Schema.String,
  groups: Schema.Array(ChangedGroup),
  /** The message that the last turn began with. Null when no files were kept for it, and for the other lists. */
  turn: Schema.NullOr(ItemId),
})
export type Repository = typeof Repository.Type
export const Changes = Schema.Union([Schema.TaggedStruct('NoRepository', {}), Repository])
export type Changes = typeof Changes.Type

/** `size` is in bytes. */
export const Picture = Schema.Struct({ url: Schema.String, size: Schema.Number })
export type Picture = typeof Picture.Type
/** What has something to see has its `version`, as `WatchVersions` tells it. */
export const Diff = Schema.Union([
  /** A side is null when the file wasn't there. */
  Schema.TaggedStruct('Text', {
    before: Schema.NullOr(Schema.String),
    after: Schema.NullOr(Schema.String),
    /** Git's names for the two. */
    ids: Schema.Struct({ before: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.String) }),
    version: Schema.String,
  }),
  Schema.TaggedStruct('Image', {
    before: Schema.NullOr(Picture),
    after: Schema.NullOr(Picture),
    version: Schema.String,
  }),
  Schema.TaggedStruct('Binary', {}),
  Schema.TaggedStruct('TooLarge', {}),
  /** What git says about the commits in between. */
  Schema.TaggedStruct('Submodule', { log: Schema.String }),
])
export type Diff = typeof Diff.Type

/** Which diff of a changed file. */
export const DiffOf = Schema.Struct({
  comparison: Comparison,
  path: Schema.String,
  from: Schema.NullOr(Schema.String),
  submodule: Schema.Boolean,
})
export type DiffOf = typeof DiffOf.Type

/** Done at once, unless it waits for its turn. */
export const QuickAction = Schema.Union([
  /** Null for all. */
  Schema.TaggedStruct('Stage', { paths: Schema.NullOr(Schema.Array(Schema.String)) }),
  Schema.TaggedStruct('Unstage', { paths: Schema.Array(Schema.String) }),
  /** Brings back a deleted file, unless there is something in its place by now. */
  Schema.TaggedStruct('Undelete', { path: Schema.String }),
  /** Loses the changes that aren't staged. */
  Schema.TaggedStruct('Restore', { path: Schema.String }),
  /** Moves an untracked file to the Trash. */
  Schema.TaggedStruct('Trash', { path: Schema.String }),
  /** Solves the conflict in a whole file, which may mean that it goes. */
  Schema.TaggedStruct('TakeSide', { path: Schema.String, side: ConflictSide }),
])
export type QuickAction = typeof QuickAction.Type
/** What the user saw of the changes. Nothing is committed when there are others by then. */
export const Shown = Schema.Struct({
  /** All that is in the list, with the old names of what was renamed. Null when it doesn't name them all. */
  paths: Schema.NullOr(Schema.Array(Schema.String)),
  /** The files whose diffs are open, with their versions as `WatchVersions` tells them. */
  open: Schema.Array(
    Schema.Struct({ path: Schema.String, from: Schema.NullOr(Schema.String), version: Schema.String }),
  ),
})
export type Shown = typeof Shown.Type
/** What talks to a server or runs the repo's hooks, which can take minutes. */
export const SlowGitAction = Schema.Union([
  /** `all` stages everything first, null nothing. `amend` is the commit to replace, if it is still the last one. */
  Schema.TaggedStruct('Commit', { message: Schema.String, amend: Schema.NullOr(Commit), all: Schema.NullOr(Shown) }),
  /** Puts all changes away, new files too. The name may be empty. */
  Schema.TaggedStruct('Stash', { name: Schema.String }),
  /** Brings the changes of a stash back. `drop` forgets it afterwards, unless there are conflicts. */
  Schema.TaggedStruct('Unstash', { commit: Commit, drop: Schema.Boolean }),
  /** Loses it. */
  Schema.TaggedStruct('DropStash', { commit: Commit }),
  /** `branch` is the one that the user saw. Another one may be checked out by then. */
  Schema.TaggedStruct('Push', { branch: Schema.String }),
  Schema.TaggedStruct('Pull', {}),
  Schema.TaggedStruct('Fetch', {}),
  /** Fetches `base` when it is on a server, and brings its commits into the branch. */
  Schema.TaggedStruct('Update', { base: Schema.String, how: Schema.Literals(['merge', 'rebase']) }),
  /** Goes on with what is stopped, or takes all of it back. */
  Schema.TaggedStruct('Continue', {}),
  Schema.TaggedStruct('Abort', {}),
])
export type SlowGitAction = typeof SlowGitAction.Type
export type GitAction = QuickAction | SlowGitAction

/** What takes a step back, as long as nothing came after it. */
export const WayBack = Schema.Union([
  /** From the commit `from` to the one before the step, on the same branch. `files` when the step changed those too. */
  Schema.TaggedStruct('Tip', {
    branch: Schema.NullOr(Schema.String),
    from: Commit,
    to: Commit,
    files: Schema.Boolean,
  }),
  /** A loose commit that no branch has. */
  Schema.TaggedStruct('Loose', { commit: Commit }),
  /**
   * `settings` are those that git keeps for the branch, by the end of their names, such as `remote`. `pull` is what was
   * fetched of its pull request, if that went too.
   */
  Schema.TaggedStruct('Deleted', {
    name: Schema.String,
    commit: Commit,
    settings: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    pull: Schema.NullOr(Schema.Struct({ ref: Schema.String, commit: Commit })),
  }),
  /** What the server had before a forced push, and has now. */
  Schema.TaggedStruct('Pushed', { branch: Schema.String, before: Commit, now: Commit }),
])
export type WayBack = typeof WayBack.Type

/** What git and the repo's hooks print. */
export const Said = Schema.TaggedStruct('Said', { text: Schema.String })
export const GitEvent = Schema.Union([
  Said,
  /** A step that replaced, added or dropped commits is done. `finished` is what it brought to its end. */
  Schema.TaggedStruct('Moved', { way: WayBack, finished: Schema.NullOr(Stopped.fields.kind) }),
])
export type GitEvent = typeof GitEvent.Type

/** Changes, commits, branches and worktrees. */
export const GitRpc = RpcGroup.make(
  /** Emits again whenever they change. */
  Rpc.make('WatchChanges', {
    payload: { place: Place, scope: Schema.Literals(['uncommitted', 'turn', 'branch']) },
    success: Changes,
    error: Rejected,
    stream: true,
  }),
  Rpc.make('WatchDiff', {
    payload: { place: Place, diff: DiffOf },
    success: Diff,
    error: Rejected,
    stream: true,
  }),
  /** One text for each diff, the same for as long as the diff is, or null when it can't be read. Emits when one changes. */
  Rpc.make('WatchVersions', {
    payload: { place: Place, diffs: Schema.Array(DiffOf) },
    success: Schema.Array(Schema.NullOr(Schema.String)),
    error: Rejected,
    stream: true,
  }),
  /** Whether an agent works in the checkout of a place, be it from another project in the same repo. */
  Rpc.make('IsWorkedIn', { payload: { place: Place }, success: Schema.Boolean, error: Rejected }),
  /** What is new since a review was last asked for in a chat. */
  Rpc.make('SeeSinceReview', {
    payload: { threadId: ThreadId, since: ReviewStart },
    success: SinceReview,
    error: Rejected,
  }),
  Rpc.make('RunGit', { payload: { place: Place, action: QuickAction }, error: Rejected }),
)
