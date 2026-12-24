import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ThreadId } from '../domain.ts'

export const AgentPreviewRpc = RpcGroup.make(
  /** Where the page of a chat's agent is. Null when it has none. */
  Rpc.make('WatchAgentPage', { payload: { threadId: ThreadId }, success: Schema.NullOr(Schema.String), stream: true }),
)
