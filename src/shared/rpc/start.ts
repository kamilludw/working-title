import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { AccountId, Message, Permission, ProjectId, Settings, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

export const TemplateId = Schema.String.pipe(Schema.brand('TemplateId'))
export type TemplateId = typeof TemplateId.Type

/** A message the user keeps, with `{{placeholders}}`. */
export const Template = Schema.Struct({
  id: TemplateId,
  /** Null for one that every project has. */
  projectId: Schema.NullOr(ProjectId),
  name: Schema.String,
  text: Schema.String,
})
export type Template = typeof Template.Type

/** A model that answers beside the thread's own. */
export const Rival = Schema.Struct({ accountId: AccountId, settings: Settings })
export type Rival = typeof Rival.Type
/** How many threads can be compared. */
export const MOST_COMPARED = 4

/** Threads that get the same messages, two or more, until the user keeps one. */
export const Group = Schema.Array(ThreadId)
export type Group = typeof Group.Type

/** A copy of the thread `main` that can be merged into it. */
export const Fork = Schema.Struct({ threadId: ThreadId, main: ThreadId })
export type Fork = typeof Fork.Type

/** Of a GitHub issue. */
export const Issue = Schema.Struct({ title: Schema.String, body: Schema.String })
export type Issue = typeof Issue.Type

const { id: _, ...template } = Template.fields

/** The ways to begin: templates, tickets, and asking several models. */
export const StartRpc = RpcGroup.make(
  Rpc.make('WatchTemplates', { success: Schema.Array(Template), stream: true }),
  /** A new one when `id` is null. */
  Rpc.make('SaveTemplate', { payload: { id: Schema.NullOr(TemplateId), ...template }, error: Rejected }),
  Rpc.make('DeleteTemplate', { payload: { id: TemplateId } }),
  /** How branches for tickets are named. Null: as `BRANCH_PATTERN`. */
  Rpc.make('ReadBranchPattern', {
    payload: { projectId: ProjectId },
    success: Schema.NullOr(Schema.String),
    error: Rejected,
  }),
  Rpc.make('SetBranchPattern', { payload: { projectId: ProjectId, pattern: Schema.String }, error: Rejected }),
  /** Null when `gh` can't tell. Fails when asking again can help, as when GitHub can't be reached. */
  Rpc.make('ReadIssue', {
    payload: { projectId: ProjectId, url: Schema.String },
    success: Schema.NullOr(Issue),
    error: Rejected,
  }),
  /**
   * A new thread, in the folder `path` of the project's repo, or else with a worktree for `branch` if it has one. Sends `text`, if any,
   * once that is there.
   */
  Rpc.make('StartThread', {
    payload: {
      projectId: ProjectId,
      accountId: AccountId,
      settings: Settings,
      permission: Permission,
      planning: Schema.Boolean,
      title: Schema.String,
      branch: Schema.String,
      path: Schema.optionalKey(Schema.String),
      text: Schema.NullOr(Schema.String),
    },
    success: ThreadId,
    error: Rejected,
  }),
  Rpc.make('WatchGroups', { success: Schema.Array(Group), stream: true }),
  /**
   * Sends a message of a thread to other models too, each in a thread like it: a new one, or a fork if there was a
   * conversation. In a repo each has a worktree of its own, a fork's with the files as they are now. `alone`: only the
   * forks get it, and there needn't be one. Returns the thread to show.
   */
  Rpc.make('Compare', {
    payload: {
      threadId: ThreadId,
      others: Schema.NonEmptyArray(Rival),
      message: Schema.NullOr(Message),
      alone: Schema.Boolean,
    },
    success: ThreadId,
    error: Rejected,
  }),
  Rpc.make('WatchForks', { success: Schema.Array(Fork), stream: true }),
  /**
   * Brings what a fork changed and said to the thread it came from, all of it or nothing, and archives the fork. `model`
   * is its name. Returns the other thread.
   */
  Rpc.make('MergeFork', { payload: { threadId: ThreadId, model: Schema.String }, success: ThreadId, error: Rejected }),
  /** Sends a message to every thread of a group. */
  Rpc.make('AskAll', { payload: { threadId: ThreadId, message: Message }, error: Rejected }),
  /** Ends the group and archives the other threads, which are returned. */
  Rpc.make('KeepThread', { payload: { threadId: ThreadId }, success: Group, error: Rejected }),
)
