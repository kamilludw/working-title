import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** The files of a place. */
export const FilesRpc = RpcGroup.make(
  /** Paths of everything git doesn't ignore, relative to the place. */
  Rpc.make('ListFiles', { payload: { place: Place }, success: Schema.Array(Schema.String), error: Rejected }),
)
