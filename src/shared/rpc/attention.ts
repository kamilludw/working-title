import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, MoveAnswer, ThreadId } from '../domain.ts'
import { PreferenceChanges, Preferences } from '../preferences.ts'
import { Rejected } from '../rejected.ts'

/**
 * A chat that has all the words, and where: an item with all of them, first of all what was said, or else the one with
 * the most. Null when only the names of the chat and its project have them.
 */
export const Hit = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.NullOr(ItemId),
  /** The words and what is around them, on one line. Empty without an item. */
  snippet: Schema.String,
  /** In milliseconds. Null for what is older than the search itself. */
  at: Schema.NullOr(Schema.Number),
  /** How many other items of the chat have all the words. */
  more: Schema.Number,
})
export type Hit = typeof Hit.Type
/**
 * Those with all the words in one item first, each time the newest first. `cut` when there may be others, `filling`
 * while the oldest can't be found yet.
 */
export const Hits = Schema.Struct({ hits: Schema.Array(Hit), cut: Schema.Boolean, filling: Schema.Boolean })
export type Hits = typeof Hits.Type

/** Which chats need the user, keeping the list tidy, and finding things in it. */
export const AttentionRpc = RpcGroup.make(
  /**
   * The chats in front of the user: two when they are compared, none when the window doesn't have the focus. `moved`:
   * they went to another chat or page, rather than to another app or back. `overview`: they have the top of the overview
   * in front of them, where a question appears that is the only one. `leftAt`: when somebody last touched the Mac, in
   * milliseconds, once nobody is there. Then nothing is in front of the user. Null while somebody is.
   */
  Rpc.make('Look', {
    payload: {
      threadIds: Schema.Array(ThreadId),
      overview: Schema.Boolean,
      moved: Schema.Boolean,
      leftAt: Schema.NullOr(Schema.Number),
    },
    error: Rejected,
  }),
  Rpc.make('MarkUnread', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('PinThread', { payload: { threadId: ThreadId, on: Schema.Boolean }, error: Rejected }),
  /** `leaving`: it was deleted, but the user can still undo that. */
  Rpc.make('ArchiveThread', {
    payload: { threadId: ThreadId, on: Schema.Union([Schema.Boolean, Schema.Literal('leaving')]) },
    error: Rejected,
  }),
  /** What the user says once a chat's work went on in another repo. `go` adds that project, which they trust. */
  Rpc.make('AnswerMove', { payload: { threadId: ThreadId, answer: MoveAnswer }, error: Rejected }),
  Rpc.make('SearchChats', { payload: { query: Schema.String }, success: Hits }),
  Rpc.make('WatchPreferences', { success: Preferences, stream: true }),
  Rpc.make('SetPreferences', { payload: { changes: PreferenceChanges } }),
)
