import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Commit } from './git.ts'

/** An earlier or other version of a file, as git has it. */
export const VersionOf = Schema.Union([
  /** On the branch that this one is meant for. The path is relative to the folder of the place. */
  Schema.TaggedStruct('OnBase', { path: Schema.String }),
  /** In a commit. The path is from the top folder of the repo, and may be an older one. */
  Schema.TaggedStruct('InCommit', { commit: Commit, path: Schema.String }),
])
export type VersionOf = typeof VersionOf.Type

export const Version = Schema.Struct({
  /** What the user knows the commit as, say `origin/main`. */
  name: Schema.String,
  /** Null when that has no such file, or none with text. */
  text: Schema.NullOr(Schema.String),
})
export type Version = typeof Version.Type

export const VersionsRpc = RpcGroup.make(
  Rpc.make('ReadVersion', { payload: { place: Place, of: VersionOf }, success: Version, error: Rejected }),
)
