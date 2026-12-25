import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { FileStyle, FileVersion, SaveResult, WriteNumber } from './files.ts'

/** What a file with a conflict needs. */
export const Conflict = Schema.Union([
  /** To be edited: git marked in it what the sides disagree about. */
  Schema.TaggedStruct('Text', {
    text: Schema.String,
    version: FileVersion,
    style: FileStyle,
    writeNumber: WriteNumber,
  }),
  /** One side has to be taken as a whole. False where a side has no such file. */
  Schema.TaggedStruct('Sides', { current: Schema.Boolean, incoming: Schema.Boolean }),
  /** Another repo in this one: only inside it can be decided which commit is right. */
  Schema.TaggedStruct('Submodule', {}),
  Schema.TaggedStruct('Solved', {}),
])
export type Conflict = typeof Conflict.Type

/** Paths are relative to the top folder of the repo. */
export const ConflictRpc = RpcGroup.make(
  Rpc.make('WatchConflict', {
    payload: { place: Place, path: Schema.String },
    success: Conflict,
    error: Rejected,
    stream: true,
  }),
  /** Writes the text, without telling git that it is solved. */
  Rpc.make('SaveConflict', {
    payload: { place: Place, path: Schema.String, text: Schema.String, version: FileVersion, style: FileStyle },
    success: SaveResult,
    error: Rejected,
  }),
)
