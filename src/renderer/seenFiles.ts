import { useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect, useRef } from 'react'
import type { Place, ProjectId, ThreadId } from '../shared/domain.ts'
import type { ChangedGroup, DiffOf } from '../shared/rpc/git.ts'
import { again } from './again.ts'
import { Backend } from './backend.ts'
import { openKey } from './changedFiles.ts'
import { folderAtom } from './files/state.ts'
import { placeOf, saved } from './ui.ts'
import { whileVisible } from './visible.ts'

/**
 * The version of the changes that the user had open, by the file's `openKey`: null until that is known. Not of files in
 * commits, which never change.
 */
export type Seen = Readonly<Record<string, string | null>>
export const NOTHING_SEEN: Seen = {}
/** The window has little room to save things. */
const MAX_SEEN = 200

const pathOf = (key: string) => key.slice(key.indexOf(' ') + 1)
const isInCommit = (key: string) => /^[0-9a-f]{40,} /.test(key)

/** Whoever opens a file sees its changes, and whoever folds it has seen them until then. */
export const withLooked = (seen: Seen, before: ReadonlySet<string>, now: ReadonlySet<string>): Seen => {
  const looked = [...before.symmetricDifference(now)].filter((key) => !isInCommit(key))
  if (looked.length === 0) return seen
  const others = Object.entries(seen).filter(([key]) => !looked.includes(key))
  return Object.fromEntries([...others, ...looked.map((key) => [key, null] as const)].slice(-MAX_SEEN))
}

/** The same object when there is nothing to fill in. */
export const withVersions = (seen: Seen, versions: Readonly<Record<string, string>>): Seen => {
  const found = Object.entries(versions).filter(([key]) => seen[key] === null)
  return found.length === 0 ? seen : { ...seen, ...Object.fromEntries(found) }
}

/** The paths whose changes are still those that the user saw, also when that was in another list. */
export const stillSeen = (seen: Seen, versions: Readonly<Record<string, string>>): ReadonlySet<string> => {
  const known = new Set(Object.entries(seen).map(([key, version]) => `${version} ${pathOf(key)}`))
  return new Set(
    Object.entries(versions).flatMap(([key, version]) => {
      const path = pathOf(key)
      return known.has(`${version} ${path}`) ? [path] : []
    }),
  )
}

export const seenAtom = Atom.family((of: ThreadId | ProjectId) => saved(`seen-${of}`, NOTHING_SEEN))

const versionsAtom = Atom.family((key: string) => {
  const [projectId, threadId, _folder, diffs] = JSON.parse(key) as [ProjectId, ThreadId | null, string, Array<DiffOf>]
  const keys = diffs.map(({ comparison, path }) => openKey(comparison, path))
  return Backend.runtime.atom(
    again(
      diffs.length === 0
        ? Stream.succeed({})
        : whileVisible(
            Stream.unwrap(
              Backend.use((client) =>
                Effect.succeed(client('WatchVersions', { place: placeOf(projectId, threadId), diffs })),
              ),
            ),
          ).pipe(
            Stream.map(
              (versions): Readonly<Record<string, string>> =>
                Object.fromEntries(
                  versions.flatMap((version, index) => (version === null ? [] : [[keys[index], version]])),
                ),
            ),
          ),
    ),
  )
})

/** The versions now of the files in a list that the user had open, by their `openKey`, and what reads them again. */
export const useVersions = (place: Place, { comparison, files }: Pick<ChangedGroup, 'comparison' | 'files'>) => {
  const seen = useAtomValue(seenAtom(place.threadId ?? place.projectId))
  const looked = new Set(Object.keys(seen).map(pathOf))
  const diffs =
    comparison._tag === 'InCommit'
      ? []
      : files.flatMap(({ from, path, submodule }) =>
          looked.has(path) && !submodule ? [{ comparison, path, from, submodule }] : [],
        )
  const atom = versionsAtom(JSON.stringify([place.projectId, place.threadId, useAtomValue(folderAtom(place)), diffs]))
  const result = useAtomValue(atom)
  // With one file more it is asked anew, and the others mustn't flicker.
  const last = useRef<Readonly<Record<string, string>>>({})
  if (AsyncResult.isSuccess(result)) last.current = result.value
  return [last.current, useAtomRefresh(atom)] as const
}

/** The paths in a list whose changes the user has seen as they are now. */
export const useSeen = (place: Place, group: ChangedGroup) => {
  const [seen, setSeen] = useAtom(seenAtom(place.threadId ?? place.projectId))
  const [versions] = useVersions(place, group)
  useEffect(() => setSeen((now) => withVersions(now, versions)), [versions, seen])
  return stillSeen(seen, versions)
}
