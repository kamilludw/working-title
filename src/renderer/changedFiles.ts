import type { ChangedFile, ChangedGroup, Comparison } from '../shared/rpc/git.ts'
import { seenFrom } from './review.ts'

export const openKey = (comparison: Comparison, path: string) =>
  `${comparison._tag === 'InCommit' ? comparison.commit : comparison._tag} ${path}`

/** The path of a changed file for the editor, seen from the folder `prefix`. Null when it can't be opened from there. */
export const editable = (comparison: Comparison, { path, status, submodule }: ChangedFile, prefix: string) => {
  const local = seenFrom(prefix, path)
  const isThere = comparison._tag !== 'InCommit' && status !== 'deleted' && !submodule
  return isThere && !local.startsWith('../') ? local : null
}

/** What is at the top of a list of files: which one, and how much of it is above the edge. */
export interface Spot {
  /** Its `openKey`. */
  readonly key: string
  readonly offset: number
}

/** The spot in a list that may have changed since: when the file is gone, at the next one. Null for the top. */
export const spotIn = (groups: ReadonlyArray<ChangedGroup>, spot: Spot | null): Spot | null => {
  if (spot === null) return null
  const keys = groups.flatMap(({ comparison, files }) => files.map(({ path }) => openKey(comparison, path)))
  if (keys.includes(spot.key)) return spot
  const group = spot.key.slice(0, spot.key.indexOf(' ') + 1)
  const next = keys.find((key) => key.startsWith(group) && key > spot.key)
  return next === undefined ? null : { key: next, offset: 0 }
}
