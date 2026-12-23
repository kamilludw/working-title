import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, PathChange, Thread, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

const payload = { threadId: ThreadId, itemId: ItemId }

/** Going back to a message. `itemId` is that of the message, or of an earlier `FilesRestored`, to undo that. */
export const UndoRpc = RpcGroup.make(
  /** What `RestoreFiles` would do. */
  Rpc.make('PreviewRestore', { payload, success: Schema.Array(PathChange), error: Rejected }),
  /** Puts the files back as they were before the message, and tells the agent with the next one. */
  Rpc.make('RestoreFiles', { payload, error: Rejected }),
  /** A new thread with what came before the message. */
  Rpc.make('ForkThread', { payload, success: Thread, error: Rejected }),
)
