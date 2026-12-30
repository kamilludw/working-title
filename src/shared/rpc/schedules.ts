import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Schedule, ScheduleId } from '../schedule.ts'

const { since: _, last: __, id, ...fields } = Schedule.fields

export const SchedulesRpc = RpcGroup.make(
  Rpc.make('WatchSchedules', { success: Schema.Array(Schedule), stream: true }),
  /** A new one when `id` is null. */
  Rpc.make('SaveSchedule', { payload: { id: Schema.NullOr(id), ...fields }, error: Rejected }),
  Rpc.make('DeleteSchedule', { payload: { id: ScheduleId } }),
  /** Now, apart from when it is due. */
  Rpc.make('RunSchedule', { payload: { id: ScheduleId }, success: ThreadId, error: Rejected }),
)
