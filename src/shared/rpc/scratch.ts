import { Rpc, RpcGroup } from 'effect/rpc'
import { Thread } from '../domain.ts'
import { Rejected } from '../rejected.ts'

export const ScratchRpc = RpcGroup.make(
  /** A chat that belongs to no project of the user's. They all work in one folder of the app's. */
  Rpc.make('CreateScratchChat', { success: Thread, error: Rejected }),
)
