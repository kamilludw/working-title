import { isInside } from '../files/paths.ts'

/** Where the conversations of a project can have been. Agents name a folder without links. */
export interface Places {
  /** Its own folder, by each of its names. */
  readonly own: ReadonlyArray<string>
  /** Those of its worktrees that are there, but for those that are projects themselves. */
  readonly worktrees: ReadonlyArray<string>
  /** What belongs to other projects, which may be inside these. */
  readonly others: ReadonlyArray<string>
}

/** The folder in which a conversation from `cwd` can go on. Null for one of another project. */
export const placeOf = (cwd: string, { others, own, worktrees }: Places): string | null => {
  const deepest = (folders: ReadonlyArray<string>) =>
    folders
      .filter((folder) => isInside(folder, cwd))
      .reduce<string | null>((best, folder) => (folder.length > (best?.length ?? 0) ? folder : best), null)
  const place = deepest([...own, ...worktrees])
  return place !== null && place.length >= (deepest(others)?.length ?? 0) ? place : null
}
