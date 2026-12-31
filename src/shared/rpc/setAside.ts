import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ProjectId, ThreadId } from '../domain.ts'

/** Something beside its task that an agent leaves to the user, in words that make sense without the chat. */
export const SetAside = Schema.Struct({
  threadId: ThreadId,
  /** Where it was seen, whatever project the chat is in. Null when the app had none there. */
  projectId: Schema.NullOr(ProjectId),
  /** No other one of the chat has it. */
  title: Schema.String,
  text: Schema.String,
  /** Whether the user saw it as the chat was put away. */
  isShown: Schema.Boolean,
})
export type SetAside = typeof SetAside.Type

export const SetAsideRpc = RpcGroup.make(
  Rpc.make('WatchSetAside', { success: Schema.Array(SetAside), stream: true }),
  Rpc.make('NoteSetAsideShown', { payload: { threadId: ThreadId, titles: Schema.Array(Schema.String) } }),
  /** Only with this text: an agent may have written another one meanwhile. */
  Rpc.make('DropSetAside', { payload: { threadId: ThreadId, title: Schema.String, text: Schema.String } }),
)
