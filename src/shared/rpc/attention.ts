import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, ThreadId } from '../domain.ts'
import { PreferenceChanges, Preferences } from '../preferences.ts'
import { Rejected } from '../rejected.ts'

/** Something in a chat that has all the words. */
export const Hit = Schema.Struct({
  threadId: ThreadId,
  itemId: ItemId,
  /** The words and what is around them, on one line. */
  snippet: Schema.String,
  /** In milliseconds. Null for what is older than the search itself. */
  at: Schema.NullOr(Schema.Number),
})
export type Hit = typeof Hit.Type

/** Which chats need the user, keeping the list tidy, and finding things in it. */
export const AttentionRpc = RpcGroup.make(
  /** The chats in front of the user: two when they are compared, none when the window doesn't have the focus. */
  Rpc.make('Look', { payload: { threadIds: Schema.Array(ThreadId) }, error: Rejected }),
  Rpc.make('PinThread', { payload: { threadId: ThreadId, on: Schema.Boolean }, error: Rejected }),
  Rpc.make('ArchiveThread', { payload: { threadId: ThreadId, on: Schema.Boolean }, error: Rejected }),
  /** Newest first. */
  Rpc.make('SearchChats', { payload: { query: Schema.String }, success: Schema.Array(Hit) }),
  Rpc.make('WatchPreferences', { success: Preferences, stream: true }),
  Rpc.make('SetPreferences', { payload: { changes: PreferenceChanges } }),
)
