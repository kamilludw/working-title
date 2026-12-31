import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Commit, Comparison, DiffOf } from './git.ts'

/** Lines `from` up to, but not with, `to`. Counted from 0. */
export const Lines = Schema.Struct({ from: Schema.Int, to: Schema.Int })
export type Lines = typeof Lines.Type
/** One change of a diff, or some lines of it: `before` was replaced by `after`. Either may be empty. */
export const Part = Schema.Struct({ before: Lines, after: Lines })
export type Part = typeof Part.Type

/** Which lines of a file only moved. The file goes by git's names for its two sides, as in `Diff`. */
export const MovedLines = Schema.Struct({
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  removed: Schema.Array(Lines),
  added: Schema.Array(Lines),
})
export type MovedLines = typeof MovedLines.Type

/** What takes a discarded part back. Git keeps both texts of the file, by their hash. */
export const Discarded = Schema.Struct({ path: Schema.String, before: Commit, after: Commit })
export type Discarded = typeof Discarded.Type

/** Both sides count lines alike, or a part would mean something else to the other one. */
export const LINE_END = /\r\n?|\n/

/** Stands for both sides of a diff, as the user saw them. */
export const fingerprintOf = async (diff: { readonly before: string | null; readonly after: string | null }) => {
  const bytes = new TextEncoder().encode(JSON.stringify([diff.before, diff.after]))
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

export const PartsRpc = RpcGroup.make(
  /** The files that have any. Nothing when git can't tell. */
  Rpc.make('WatchMoved', {
    payload: { place: Place, comparison: Comparison },
    success: Schema.Array(MovedLines),
    error: Rejected,
    stream: true,
  }),
  /**
   * Stages or discards parts of the diff from what is staged to the file, or unstages parts of the one from the last
   * commit to what is staged. Refused when the diff is no longer the one of `seen`. Only a discarded part has a way back.
   */
  Rpc.make('ApplyParts', {
    payload: {
      place: Place,
      diff: DiffOf,
      seen: Schema.String,
      how: Schema.Literals(['stage', 'unstage', 'discard']),
      parts: Schema.Array(Part),
    },
    success: Schema.NullOr(Discarded),
    error: Rejected,
  }),
  /** Keeps what was changed elsewhere in the file since. */
  Rpc.make('PutBack', { payload: { place: Place, discarded: Discarded }, error: Rejected }),
)
