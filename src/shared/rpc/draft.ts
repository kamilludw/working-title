import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, Place, ThreadId } from '../domain.ts'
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
  /** One line on what was tried after a message, for a new thread from there. Null when nothing of it was undone last. */
  Rpc.make('DescribeAttempt', {
    payload: { threadId: ThreadId, itemId: ItemId },
    success: Schema.NullOr(Schema.String),
    error: Rejected,
  }),
  /** Which pieces of an answer to keep, by their numbers in `piecesOf`. `kept` are those that are left of it, null for all. */
  Rpc.make('ShortenAnswer', {
    payload: { place: Place, text: Schema.String, kept: Schema.NullOr(Schema.Array(Schema.Number)) },
    success: Schema.Array(Schema.Number),
    error: Rejected,
  }),
  /** New lines instead of `lines`, as `wish` says. The text comes from the editor, as it may not be saved. */
  Rpc.make('EditCode', {
    payload: {
      place: Place,
      path: Schema.String,
      wish: Schema.String,
      before: Schema.String,
      lines: Schema.String,
      after: Schema.String,
    },
    success: Schema.String,
    error: Rejected,
  }),
)
