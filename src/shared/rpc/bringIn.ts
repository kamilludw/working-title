import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { AccountId, ProjectId, Thread } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** An agent's own name for a conversation. */
export const ConversationId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
).pipe(Schema.brand('ConversationId'))
export type ConversationId = typeof ConversationId.Type

/** One that began outside the app, in the folder of a project or of its worktree, or somewhere inside these. */
export const Conversation = Schema.Struct({
  id: ConversationId,
  title: Schema.String,
  cwd: Schema.String,
  /** Whether that folder is gone, as after `claude -w`. */
  removed: Schema.Boolean,
  /** When it was last used, in milliseconds. */
  at: Schema.Number,
})
export type Conversation = typeof Conversation.Type

export const BringInRpc = RpcGroup.make(
  /** Those of an account that no chat was made of, newest first. Slow: it may have to start the agent. */
  Rpc.make('ListConversations', {
    payload: { projectId: ProjectId, accountId: AccountId },
    success: Schema.Array(Conversation),
    error: Rejected,
  }),
  /** Makes a chat that goes on with a copy of the conversation. */
  Rpc.make('BringIn', {
    payload: { projectId: ProjectId, accountId: AccountId, id: ConversationId },
    success: Thread,
    error: Rejected,
  }),
)
