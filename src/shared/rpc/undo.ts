import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, PathChange, Thread, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

const payload = { threadId: ThreadId, itemId: ItemId }

export const RestorePreview = Schema.Struct({
  changes: Schema.Array(PathChange),
  /** What is new since and stays, as there is no copy of it: too large, not readable, or a repo of its own. */
  stays: Schema.Array(Schema.String),
  /** What the agent wrote since outside the repo, by its whole path. It stays too. */
  elsewhere: Schema.Array(Schema.String),
})
export type RestorePreview = typeof RestorePreview.Type

/** Going back to a message. `itemId` is that of the message, or of an earlier `FilesRestored`, to undo that. */
export const UndoRpc = RpcGroup.make(
  /** What `RestoreFiles` would do. */
  Rpc.make('PreviewRestore', { payload, success: RestorePreview, error: Rejected }),
  /**
   * Puts the files back as they were before the message, and tells the agent with the next one. Refused when that would
   * change others than `changes`, which the user saw.
   */
  Rpc.make('RestoreFiles', { payload: { ...payload, changes: RestorePreview.fields.changes }, error: Rejected }),
  /** A new thread with what came before the message. */
  Rpc.make('ForkThread', { payload, success: Thread, error: Rejected }),
)
