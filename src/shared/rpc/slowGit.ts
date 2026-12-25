import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { BranchAction, BranchEvent } from './branches.ts'
import { GitEvent, SlowGitAction } from './git.ts'

export const SlowAction = Schema.Union([SlowGitAction, BranchAction])
export type SlowAction = typeof SlowAction.Type
export const SlowEvent = Schema.Union([GitEvent, BranchEvent])
export type SlowEvent = typeof SlowEvent.Type

/** How much of what is printed is kept, in letters: not more than anybody reads. */
export const MAX_SAID = 20_000

/** What git does for minutes. It goes on until it ends or is stopped, also when the window that began it is gone. */
export const SlowGitRpc = RpcGroup.make(
  Rpc.make('RunSlowly', {
    payload: { place: Place, action: SlowAction },
    success: SlowEvent,
    error: Rejected,
    stream: true,
  }),
  /** What goes on in a place, or has ended without anybody there to hear it. */
  Rpc.make('ReadRunning', { payload: { place: Place }, success: Schema.NullOr(SlowAction) }),
  /** The same as from `RunSlowly`, with the end of what it said so far. How it ended is only told once. */
  Rpc.make('FollowRunning', { payload: { place: Place }, success: SlowEvent, error: Rejected, stream: true }),
  Rpc.make('StopRunning', { payload: { place: Place } }),
)
