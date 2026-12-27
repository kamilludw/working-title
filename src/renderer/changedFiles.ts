import { seenFrom } from '../shared/paths.ts'
import { type ChangedFile, type ChangedGroup, type Comparison, isCounted, totalOf } from '../shared/rpc/git.ts'
import type { ChangesScope } from './changes.ts'
import { isWritten, type ReviewComment } from './review.ts'
import type { Step } from './steps.ts'

export const openKey = (comparison: Comparison, path: string) =>
  `${comparison._tag === 'InCommit' ? comparison.commit : comparison._tag} ${path}`

/** The path of a changed file for the editor, seen from the folder `prefix`. Null when it can't be opened from there. */
export const editable = (comparison: Comparison, { path, status, submodule }: ChangedFile, prefix: string) => {
  const local = seenFrom(prefix, path)
  const isThere = comparison._tag !== 'InCommit' && status !== 'deleted' && !submodule
  return isThere && !local.startsWith('../') ? local : null
}

/** With how many files it had before the filter, if there is one, and whether the lines of all those were counted. */
export type ListedGroup = ChangedGroup & { readonly total?: number; readonly counted?: boolean }
/** How many lines the files of a list have. Null when not all were counted. */
export const linesOf = (group: ListedGroup) => (group.counted === false ? null : totalOf([group]).lines)

export const needsFilter = (groups: ReadonlyArray<ChangedGroup>) =>
  groups.reduce((sum, { files, unlisted }) => sum + files.length + unlisted, 0) > 15
/** The groups with only the files that `filter` finds, and those with conflicts. */
export const matching = (groups: ReadonlyArray<ChangedGroup>, filter: string): ReadonlyArray<ListedGroup> => {
  const wanted = filter.trim().toLowerCase()
  if (wanted === '' || !needsFilter(groups)) return groups
  const isWanted = (path: string | null) => path?.toLowerCase().includes(wanted) ?? false
  return groups.map((group) => ({
    ...group,
    files: group.files.filter(({ from, path, status }) => status === 'conflicted' || isWanted(path) || isWanted(from)),
    total: group.files.length + group.unlisted,
    // Of those it leaves, nobody could tell.
    counted: isCounted([group]),
  }))
}

/** What git has to be told to stage or unstage them. */
export const pathsOf = (files: ReadonlyArray<ChangedFile>) =>
  files.flatMap(({ from, path }) => (from === null ? [path] : [from, path]))

/** What is at the top of a list of files: which one, and how much of it is above the edge. */
export interface Spot {
  /** Its `openKey`. */
  readonly key: string
  readonly offset: number
}

const keysOf = (groups: ReadonlyArray<ChangedGroup>) =>
  groups.flatMap(({ comparison, files }) => files.map(({ path }) => openKey(comparison, path)))
export const hasKey = (groups: ReadonlyArray<ChangedGroup>, key: string) => keysOf(groups).includes(key)

/** The spot in a list that may have changed since: when the file is gone, at the next one. Null for the top. */
export const spotIn = (groups: ReadonlyArray<ChangedGroup>, spot: Spot | null): Spot | null => {
  if (spot === null) return null
  const keys = keysOf(groups)
  if (keys.includes(spot.key)) return spot
  const group = spot.key.slice(0, spot.key.indexOf(' ') + 1)
  const next = keys.find((key) => key.startsWith(group) && key > spot.key)
  return next === undefined ? null : { key: next, offset: 0 }
}

/** Where the keyboard goes on once a file is gone from the drawn `keys`: at the next one of its group, or the last. */
export const nextTo = (keys: ReadonlyArray<string>, gone: string) => {
  const group = keys.filter((key) => key.startsWith(gone.slice(0, gone.indexOf(' ') + 1)))
  return group.find((key) => key >= gone) ?? group.at(-1) ?? keys[0] ?? null
}

/**
 * Where to show a comment on the files as they are: the list it was made in, if that still has the file, or else the
 * first that does. The key is that of the file in it.
 */
export const listWith = (
  path: string,
  lists: ReadonlyArray<{ readonly scope: ChangesScope; readonly groups: ReadonlyArray<ChangedGroup> }>,
  madeOn?: Comparison['_tag'],
) => {
  const found = lists.flatMap(({ groups, scope }) =>
    groups
      .filter(({ files }) => files.some((file) => file.path === path))
      .map(({ comparison }) => ({ scope, comparison })),
  )
  const best = found.find(({ comparison }) => comparison._tag === madeOn) ?? found[0]
  return best ? { scope: best.scope, key: openKey(best.comparison, path) } : null
}

const commentsKey = (path: string, commit: string | null) => `${commit ?? ''} ${path}`
/** How many comments each file has. */
export const countComments = (comments: ReadonlyArray<ReviewComment>) => {
  const counts: Record<string, number> = {}
  for (const { commit = null, path } of comments.filter(isWritten))
    counts[commentsKey(path, commit)] = (counts[commentsKey(path, commit)] ?? 0) + 1
  return counts
}
export const countIn = (counts: Readonly<Record<string, number>>, comparison: Comparison, path: string) =>
  counts[commentsKey(path, comparison._tag === 'InCommit' ? comparison.commit : null)] ?? 0

/** Whether there are lines to see, as far as the list can tell: git doesn't count those of binary files. */
const mayHaveLines = ({ lines, status, submodule }: ChangedFile) =>
  !submodule && (lines === null ? status === 'untracked' || status === 'conflicted' : lines.added + lines.removed > 0)

/** The key of the next file with lines to see, or of the one before. Null at the end of the list. */
export const nextFile = (groups: ReadonlyArray<ChangedGroup>, key: string, step: Step) => {
  const all = groups.flatMap(({ comparison, files }) =>
    files.map((file) => ({ key: openKey(comparison, file.path), isStop: mayHaveLines(file) })),
  )
  const at = all.findIndex((file) => file.key === key)
  if (at === -1) return null
  const next = step === 1 ? all.slice(at + 1).find((it) => it.isStop) : all.slice(0, at).findLast((it) => it.isStop)
  return next?.key ?? null
}
