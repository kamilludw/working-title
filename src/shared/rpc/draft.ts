import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Commit } from './git.ts'

/** Texts that an agent proposes. Closing a request stops the agent. */
export const DraftRpc = RpcGroup.make(
  /** A message for what `Commit` would commit. `hint` is what the user wrote already. */
  Rpc.make('DraftCommitMessage', {
    payload: { place: Place, hint: Schema.String, amend: Schema.NullOr(Commit), all: Schema.Boolean },
    success: Schema.String,
    error: Rejected,
  }),
  /** For the commits that the branch has and `base` lacks. */
  Rpc.make('DraftPullRequest', {
    payload: { place: Place, base: Schema.String, hint: Schema.String },
    success: Schema.Struct({ title: Schema.String, body: Schema.String }),
    error: Rejected,
  }),
)
