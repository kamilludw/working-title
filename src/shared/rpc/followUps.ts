import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ThreadId } from '../domain.ts'
import { FollowUp } from '../followUp.ts'
import { Rejected } from '../rejected.ts'

export const FollowUpsRpc = RpcGroup.make(
  Rpc.make('WatchFollowUps', { success: Schema.Array(FollowUp), stream: true }),
  /** Replaces the one the chat has. */
  Rpc.make('SaveFollowUp', { payload: FollowUp.fields, error: Rejected }),
  Rpc.make('DeleteFollowUp', { payload: { threadId: ThreadId } }),
)
