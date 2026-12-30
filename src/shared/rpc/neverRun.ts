import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ProjectId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

export const NeverRuleId = Schema.String.pipe(Schema.brand('NeverRuleId'))
export type NeverRuleId = typeof NeverRuleId.Type

/** A command that agents are refused, whatever they may do otherwise. */
export const NeverRule = Schema.Struct({
  id: NeverRuleId,
  /** Null for one that counts in every project. */
  projectId: Schema.NullOr(ProjectId),
  command: Schema.String,
  /** What the user wants instead. Empty when there is nothing to say. */
  instead: Schema.String,
})
export type NeverRule = typeof NeverRule.Type

const { id: _, ...rule } = NeverRule.fields

export const NeverRunRpc = RpcGroup.make(
  Rpc.make('WatchNeverRules', { success: Schema.Array(NeverRule), stream: true }),
  /** A new one when `id` is null. It holds from the next command on, also in turns that run. */
  Rpc.make('SaveNeverRule', { payload: { id: Schema.NullOr(NeverRuleId), ...rule }, error: Rejected }),
  Rpc.make('DeleteNeverRule', { payload: { id: NeverRuleId } }),
)
