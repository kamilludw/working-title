import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ThreadId } from '../domain.ts'
import { Lookout } from '../lookout.ts'
import { Rejected } from '../rejected.ts'

/** Only an agent sets one, as only that can write the script. */
export const LookoutsRpc = RpcGroup.make(
  Rpc.make('WatchLookouts', { success: Schema.Array(Lookout), stream: true }),
  /** Ends once it has looked. */
  Rpc.make('LookNow', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('DeleteLookout', { payload: { threadId: ThreadId } }),
)
