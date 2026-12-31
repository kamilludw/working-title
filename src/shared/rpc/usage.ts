import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { AccountId, ContextPart, ProjectId, Provider, ThreadId, TokenUse } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** What an agent used in a project on a day, which is one like `2026-12-24`. Both may be gone by now. */
export const DayUse = Schema.Struct({
  day: Schema.String,
  provider: Provider,
  projectId: ProjectId,
  ...TokenUse.fields,
})
export type DayUse = typeof DayUse.Type
export const AccountUse = Schema.Struct({ account: AccountId, provider: Provider, ...TokenUse.fields })

export const USAGE_DAYS = 30

/**
 * What came of using a saved reset. Only with `noEffect` it is gone for nothing. `usedBefore`: an earlier try had used
 * it, maybe for a limit before this one.
 */
export const UsedReset = Schema.Literals(['goesOn', 'nothingToReset', 'noCredit', 'noEffect', 'usedBefore'])
export type UsedReset = typeof UsedReset.Type

export const UsageRpc = RpcGroup.make(
  /** The last `USAGE_DAYS` days. */
  Rpc.make('ReadUsage', { success: Schema.Array(DayUse) }),
  /** What a thread used since it began. */
  Rpc.make('ReadThreadUsage', { payload: { threadId: ThreadId }, success: Schema.Array(AccountUse) }),
  /** What fills the agent's context, the largest first. Null until the agent tells. */
  Rpc.make('WatchContextParts', {
    payload: { threadId: ThreadId },
    success: Schema.NullOr(Schema.Array(ContextPart)),
    error: Rejected,
    stream: true,
  }),
  /** Lets a thread go on by itself once the limit that stopped it is over. Taking the message from its queue cancels. */
  Rpc.make('ContinueAfterLimit', { payload: { threadId: ThreadId }, error: Rejected }),
  /** Resets of its limits that an account has saved. `until`: when the first of them ends, if that is known. */
  Rpc.make('ReadSavedResets', {
    payload: { accountId: AccountId },
    success: Schema.NullOr(Schema.Struct({ count: Schema.Number, until: Schema.NullOr(Schema.Number) })),
    error: Rejected,
  }),
  /** Can't be undone, so only after the user has confirmed it. */
  Rpc.make('UseSavedReset', { payload: { threadId: ThreadId }, success: UsedReset, error: Rejected }),
)
