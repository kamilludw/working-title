import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, ThreadId } from '../domain.ts'
import { PreferenceChanges, Preferences } from '../preferences.ts'
import { Rejected } from '../rejected.ts'

/** A chat with something that has all the words: what was said, if any of that has them, or else the newest. */
export const Hit = Schema.Struct({
  threadId: ThreadId,
  itemId: ItemId,
  /** The words and what is around them, on one line. */
  snippet: Schema.String,
  /** In milliseconds. Null for what is older than the search itself. */
  at: Schema.NullOr(Schema.Number),
  /** How many others there are in the chat. */
  more: Schema.Number,
})
export type Hit = typeof Hit.Type
/** Newest first. `cut` when there may be others. */
export const Hits = Schema.Struct({ hits: Schema.Array(Hit), cut: Schema.Boolean })
export type Hits = typeof Hits.Type

/** Which chats need the user, keeping the list tidy, and finding things in it. */
export const AttentionRpc = RpcGroup.make(
  /**
   * The chats in front of the user: two when they are compared, none when the window doesn't have the focus. `moved`:
   * they went to another chat or page, rather than to another app or back. `overview`: they have the top of the overview
   * in front of them, where a question appears that is the only one.
   */
  Rpc.make('Look', {
    payload: { threadIds: Schema.Array(ThreadId), overview: Schema.Boolean, moved: Schema.Boolean },
    error: Rejected,
  }),
  Rpc.make('MarkUnread', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('PinThread', { payload: { threadId: ThreadId, on: Schema.Boolean }, error: Rejected }),
  /** `leaving`: it was deleted, but the user can still undo that. */
  Rpc.make('ArchiveThread', {
    payload: { threadId: ThreadId, on: Schema.Union([Schema.Boolean, Schema.Literal('leaving')]) },
    error: Rejected,
  }),
  Rpc.make('SearchChats', { payload: { query: Schema.String }, success: Hits }),
  Rpc.make('WatchPreferences', { success: Preferences, stream: true }),
  Rpc.make('SetPreferences', { payload: { changes: PreferenceChanges } }),
)
