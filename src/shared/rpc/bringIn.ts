import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { AccountId, ItemId, ProjectId, Thread } from '../domain.ts'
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
  /** Whether it is here already, but was used elsewhere after that. */
  wentOn: Schema.Boolean,
})
export type Conversation = typeof Conversation.Type

/** One that has the words of a search. */
export const Distant = Schema.Struct({
  projectId: ProjectId,
  accountId: AccountId,
  conversation: Conversation,
  /** What was said there, on one line. Empty when only its title and its project's name have the words. */
  snippet: Schema.String,
  /** Those that are in what was said there. */
  words: Schema.Array(Schema.String),
})
export type Distant = typeof Distant.Type
export const Distants = Schema.Struct({
  /** Newest first. */
  hits: Schema.Array(Distant),
  /** There may be others. */
  cut: Schema.Boolean,
  /** Some are still being read, or an agent hasn't answered yet. */
  reading: Schema.Boolean,
  /** Those that could not tell. */
  failed: Schema.Array(AccountId),
})
export type Distants = typeof Distants.Type

export const BringInRpc = RpcGroup.make(
  /** Those of an account that no chat was made of, or that went on since, newest first. Slow: it may have to start the agent. */
  Rpc.make('ListConversations', {
    payload: { projectId: ProjectId, accountId: AccountId },
    success: Schema.Array(Conversation),
    error: Rejected,
  }),
  /**
   * Those like that of all projects and accounts that have every word in what was said, their title
   * or the project's name. Ends once all have answered. Without words the agents only get ready.
   */
  Rpc.make('SearchElsewhere', { payload: { query: Schema.String }, success: Distants, stream: true }),
  /**
   * Makes a chat that goes on with a copy of the conversation. `itemId` is where all of the words were said, null when
   * that isn't among what is shown of it. `at` is from the list: one that is here already has to have gone on since.
   */
  Rpc.make('BringIn', {
    payload: {
      ...{ projectId: ProjectId, accountId: AccountId, id: ConversationId },
      ...{ at: Schema.Number, words: Schema.Array(Schema.String) },
    },
    success: Schema.Struct({ thread: Thread, itemId: Schema.NullOr(ItemId) }),
    error: Rejected,
  }),
)
