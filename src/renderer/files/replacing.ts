import type { Text } from '@codemirror/state'
import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Change } from '../../shared/edits.ts'
import { inverseOf, matcherFor, replaceableIn, replacementFor } from '../../shared/replace.ts'
import type { FileVersion, Replaceable, ReplaceResult } from '../../shared/rpc/files.ts'
import { Backend } from '../backend.ts'
import { useCall } from '../call.ts'
import { bufferAtom, folderAtom, optionsAtom, queryAtom, tabsAtom, unsavedAtom } from './state.ts'
import type { Buffers } from './useBuffers.ts'

/** Whether the search in files replaces, and with what. */
export const replacingAtom = Atom.make(false).pipe(Atom.keepAlive)
export const replacementAtom = Atom.make('').pipe(Atom.keepAlive)

/** What the matches were found in: a file as it is on disk, or the unsaved text of an open one. */
type Source = { readonly _tag: 'Disk'; readonly version: FileVersion } | { readonly _tag: 'Editor'; readonly doc: Text }
export interface PlannedFile {
  readonly path: string
  readonly source: Source
  readonly matches: ReadonlyArray<Replaceable>
}

const onDiskAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    get(folderAtom(place))
    const payload = { place, query: get(queryAtom), options: get(optionsAtom) }
    return Effect.delay(
      Effect.map(
        Backend.use((client) => client('FindReplaceable', payload)),
        // What it was found with belongs to the answer: the next search may be on its way.
        (found) => ({ ...found, ...payload }),
      ),
      '150 millis',
    )
  }),
)
/** Everything that can be replaced. `found` is another object after each search, also when nothing is different. */
export const planAtom = Atom.family((place: Place) =>
  Atom.make((get) => {
    const folder = get(folderAtom(place))
    return AsyncResult.map(get(onDiskAtom(place)), (found) => {
      const unsaved = get(tabsAtom(folder)).open.filter((path) => get(unsavedAtom(`${folder}/${path}`)))
      const inEditors = unsaved.flatMap((path): ReadonlyArray<PlannedFile> => {
        const doc = get(bufferAtom(`${folder}/${path}`))?.doc
        if (!doc || found.query === '') return []
        const matches = replaceableIn(doc.toString(), matcherFor(found.query, found.options), null)
        return matches.length === 0 ? [] : [{ path, source: { _tag: 'Editor', doc }, matches }]
      })
      const onDisk = found.files
        .filter(({ path }) => !unsaved.includes(path))
        .map(({ matches, path, version }): PlannedFile => ({ path, source: { _tag: 'Disk', version }, matches }))
      return { found, capped: found.capped, files: [...inEditors, ...onDisk] }
    })
  }),
)

/** A file to change, first to last, and how it was before that. */
interface Step {
  readonly path: string
  readonly source: Source
  readonly changes: ReadonlyArray<Change>
  readonly olds: ReadonlyArray<string>
}
export interface Outcome {
  readonly did: 'replaced' | 'undid'
  readonly count: number
  readonly files: number
  readonly refused: ReplaceResult['refused']
  /** What takes it back. */
  readonly undo: ReadonlyArray<Step>
}
/** What the last replacement in a folder did, until the user has seen enough of it. */
export const outcomeAtom = Atom.family((_folder: string) => Atom.make<Outcome | null>(null).pipe(Atom.keepAlive))

export const stepFor = (
  { matches, path, source }: PlannedFile,
  replacement: string,
  regex: boolean,
  isLeftOut: (index: number) => boolean,
): Step => {
  const chosen = matches.filter((_, index) => !isLeftOut(index))
  return {
    path,
    source,
    olds: chosen.map(({ old }) => old),
    changes: chosen.map((match) => ({
      from: match.from,
      to: match.from + match.old.length,
      insert: replacementFor(match, replacement, regex),
    })),
  }
}

/** Replaces, and undoes that, on disk and in the editors with unsaved text alike. */
export const useReplace = (place: Place, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return async (steps: ReadonlyArray<Step>, did: Outcome['did']) => {
    const folder = registry.get(folderAtom(place))
    const fileOf = (path: string) => `${folder}/${path}`
    const docOf = (path: string) => registry.get(bufferAtom(fileOf(path)))?.doc
    const refused: Array<ReplaceResult['refused'][number]> = []
    const undo: Array<Step> = []
    let count = 0
    const finish = ({ changes, olds, path }: Step, source: Source) => {
      count += changes.length
      undo.push({ path, source, changes: inverseOf(changes, olds), olds: changes.map(({ insert }) => insert) })
    }

    const onDisk = steps.flatMap((step) => {
      const { changes, path, source } = step
      if (source._tag === 'Editor') return []
      if (!registry.get(unsavedAtom(fileOf(path)))) return [{ step, file: { path, version: source.version, changes } }]
      refused.push({ path, why: `${path} has unsaved text now.` })
      return []
    })
    if (onDisk.length > 0) {
      const files = onDisk.map(({ file }) => file)
      const answered = await call((client) =>
        Effect.map(client('ReplaceInFiles', { place, files }), (result) => {
          refused.push(...result.refused)
          for (const { path, version } of result.done) {
            const step = onDisk.find(({ file }) => file.path === path)?.step
            if (step) finish(step, { _tag: 'Disk', version })
          }
        }),
      )
      if (!answered) return
    }
    for (const step of steps) {
      const { changes, path, source } = step
      if (source._tag === 'Disk') continue
      if (docOf(path) !== source.doc) {
        refused.push({ path, why: `${path} has changed since.` })
        continue
      }
      // Saved meanwhile, so the new text belongs on disk too.
      const wasSaved = !registry.get(unsavedAtom(fileOf(path)))
      buffers.edit(path, [...changes])
      const doc = docOf(path)
      if (doc) finish(step, { _tag: 'Editor', doc })
      if (wasSaved) void buffers.save(path)
    }
    registry.set(outcomeAtom(folder), { did, count, files: undo.length, refused, undo })
    registry.refresh(onDiskAtom(place))
  }
}
