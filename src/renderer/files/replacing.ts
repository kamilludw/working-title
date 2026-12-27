import type { Text } from '@codemirror/state'
import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom, AtomRegistry } from 'effect/reactivity'
import { useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import { applyChanges, type Change } from '../../shared/edits.ts'
import { inverseOf, MAX_MATCHES, replacementFor } from '../../shared/replace.ts'
import type { FileVersion, Replaceable, ReplaceResult } from '../../shared/rpc/files.ts'
import { Backend } from '../backend.ts'
import { useCall } from '../call.ts'
import { baseOf } from './buffer.ts'
import { bufferAtom, folderAtom, optionsAtom, queryAtom, searchFolderAtom, tabsAtom, unsavedAtom } from './state.ts'
import { allOpen, isIn } from './tabs.ts'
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
    const folder = get(searchFolderAtom(get(folderAtom(place))))
    const payload = { place, folder, query: get(queryAtom), options: get(optionsAtom) }
    return Effect.delay(
      Backend.use((client) => client('FindReplaceable', payload)),
      '150 millis',
    )
  }),
)
/** Not the buffer, which is another one whenever the cursor moves. */
const docAtom = Atom.family((file: string) => Atom.make((get) => get(bufferAtom(file))?.doc ?? null))
const inEditorAtom = Atom.family((file: string) =>
  Backend.runtime.atom((get) => {
    const doc = get(docAtom(file))
    const payload = { text: doc?.toString() ?? '', query: get(queryAtom), options: get(optionsAtom) }
    return Effect.delay(
      Effect.map(
        Backend.use((client) => client('FindInText', payload)),
        (matches) => ({ doc, matches }),
      ),
      '150 millis',
    )
  }),
)
const NOT_YET = AsyncResult.success({ doc: null, matches: [] }, { waiting: true })
/** Everything that can be replaced. */
export const planAtom = Atom.family((place: Place) =>
  Atom.make((get) => {
    const folder = get(folderAtom(place))
    const searched = get(searchFolderAtom(folder)).path
    const unsaved = allOpen(get(tabsAtom(folder))).filter(
      (path) => (searched === '' || isIn(path, searched)) && get(unsavedAtom(`${folder}/${path}`)),
    )
    const editors = AsyncResult.all(
      unsaved.map((path) => {
        const result = get(inEditorAtom(`${folder}/${path}`))
        // The rest of the list stays when the user starts to type in one more file.
        return AsyncResult.isInitial(result) ? NOT_YET : result
      }),
    )
    return AsyncResult.map(AsyncResult.all([get(onDiskAtom(place)), editors]), ([found, editors]) => {
      const inEditors = editors.flatMap(({ doc, matches }, index): ReadonlyArray<PlannedFile> => {
        const path = unsaved[index]
        if (!doc || path === undefined || matches.length === 0) return []
        return [{ path, source: { _tag: 'Editor', doc }, matches }]
      })
      const onDisk = found.files
        .filter(({ path }) => !unsaved.includes(path))
        .map(({ matches, path, version }): PlannedFile => ({ path, source: { _tag: 'Disk', version }, matches }))
      const capped = found.capped || inEditors.some(({ matches }) => matches.length === MAX_MATCHES)
      const skipped = found.skipped.filter(({ path }) => !unsaved.includes(path))
      return { capped, skipped, files: [...inEditors, ...onDisk] }
    })
  }),
)

/** What is looked for, and where. */
const askedAtom = Atom.family((folder: string) =>
  Atom.make((get) => JSON.stringify([get(queryAtom), get(optionsAtom), get(searchFolderAtom(folder)).path])),
)
/** By what is around each match, so that it stays the same when an unsaved text changes elsewhere. */
export const keysOf = ({ matches, path }: Pick<PlannedFile, 'matches' | 'path'>) => {
  const seen = new Map<string, number>()
  return matches.map(({ after, before, old }) => {
    const key = [path, before, old, after].join('\0')
    const nth = seen.get(key) ?? 0
    seen.set(key, nth + 1)
    return `${key}\0${nth}`
  })
}
const NONE: ReadonlySet<string> = new Set()
const unticked = Atom.family((_folder: string) => Atom.make({ asked: '', keys: NONE }).pipe(Atom.keepAlive))
/** The matches that the user leaves out, by their keys. For something else that is looked for, none are. */
export const leftOutAtom = Atom.family((folder: string) =>
  Atom.writable(
    (get) => (get(unticked(folder)).asked === get(askedAtom(folder)) ? get(unticked(folder)).keys : NONE),
    (context, keys: ReadonlySet<string>) =>
      context.set(unticked(folder), { asked: context.get(askedAtom(folder)), keys }),
  ),
)

/** A file to change, first to last, and how it was before that. */
export interface Step {
  readonly path: string
  readonly source: Source
  readonly changes: ReadonlyArray<Change>
  readonly olds: ReadonlyArray<string>
  /** Where the matches begin that were left out. */
  readonly leftOut?: ReadonlyArray<number>
}
export interface Outcome {
  readonly did: 'replaced' | 'undid'
  readonly count: number
  readonly files: number
  readonly refused: ReplaceResult['refused']
  /** What takes it back. */
  readonly undo: ReadonlyArray<Step>
  /** What was looked for. The places in `undo` say nothing about another search. */
  readonly asked: string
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
    leftOut: matches.flatMap(({ from }, index) => (isLeftOut(index) ? [from] : [])),
    changes: chosen.map((match) => ({
      from: match.from,
      to: match.from + match.old.length,
      insert: replacementFor(match, replacement, regex),
    })),
  }
}

/** What takes back a step that was taken. `source` is what the file is now. */
export const backFrom = ({ changes, leftOut = [], olds, path }: Omit<Step, 'source'>, source: Source): Step => ({
  path,
  source,
  changes: inverseOf(changes, olds),
  olds: changes.map(({ insert }) => insert),
  // A change that begins where a match was left out puts back what was deleted before it.
  leftOut: leftOut.map((at) =>
    changes.reduce((moved, { from, insert, to }) => (from <= at ? moved + insert.length - (to - from) : moved), at),
  ),
})

const isSame = (a: Source, b: Source) =>
  a._tag === 'Disk' ? b._tag === 'Disk' && a.version === b.version : b._tag === 'Editor' && a.doc === b.doc
/** The keys of what is left out after `steps` were taken, by place: a replacement may be in the text around it. */
export const keysAfter = (
  keys: ReadonlySet<string>,
  steps: ReadonlyArray<Step>,
  files: ReadonlyArray<PlannedFile>,
): ReadonlySet<string> => {
  const now = new Set(keys)
  for (const { leftOut = [], path, source } of steps) {
    const file = files.find((file) => file.path === path && isSame(file.source, source))
    if (!file || leftOut.length === 0) continue
    for (const key of keys) if (key.startsWith(`${path}\0`)) now.delete(key)
    for (const [index, key] of keysOf(file).entries())
      if (leftOut.includes(file.matches[index]?.from ?? -1)) now.add(key)
  }
  return now
}

/** Replaces, and undoes that, on disk and in the editors with unsaved text alike. */
export const useReplace = (place: Place, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return async (steps: ReadonlyArray<Step>, did: Outcome['did']) => {
    const folder = registry.get(folderAtom(place))
    const before = registry.get(outcomeAtom(folder))
    const asked = did === 'undid' && before ? before.asked : registry.get(askedAtom(folder))
    const fileOf = (path: string) => `${folder}/${path}`
    const docOf = (path: string) => registry.get(bufferAtom(fileOf(path)))?.doc
    const refused: Array<ReplaceResult['refused'][number]> = []
    const undo: Array<Step> = []
    let count = 0
    const finish = (step: Step, source: Source) => {
      count += step.changes.length
      undo.push(backFrom(step, source))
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
          for (const { path, version, writeNumber } of result.done) {
            const step = onDisk.find(({ file }) => file.path === path)?.step
            if (!step) continue
            // At once: this may be undone before the backend tells.
            const buffer = registry.get(bufferAtom(fileOf(path)))
            const base = buffer && baseOf(buffer)
            if (base?.text && step.source._tag === 'Disk' && base.version === step.source.version)
              buffers.read(path, {
                content: {
                  _tag: 'Text',
                  version,
                  text: applyChanges(base.text.toString(), step.changes),
                  style: base.style,
                },
                writeNumber,
              })
            finish(step, { _tag: 'Disk', version })
          }
        }),
      )
      if (!answered) return
    }
    for (const step of steps) {
      const { changes, path, source } = step
      if (source._tag === 'Disk') continue
      // Saved meanwhile, so the new text belongs on disk too.
      const wasSaved = !registry.get(unsavedAtom(fileOf(path)))
      if (!buffers.edit(path, source.doc, changes)) {
        refused.push({ path, why: `${path} has changed since.` })
        continue
      }
      const doc = docOf(path)
      if (doc) finish(step, { _tag: 'Editor', doc })
      if (wasSaved) void buffers.save(path)
    }
    registry.set(outcomeAtom(folder), { did, count, files: undo.length, refused, undo, asked })
    registry.refresh(onDiskAtom(place))
    if (!undo.some(({ leftOut = [] }) => leftOut.length > 0)) return
    const next = AtomRegistry.getResult(registry, planAtom(place), { suspendOnWaiting: true })
    const plan = await Effect.runPromise(Effect.orElseSucceed(next, () => null))
    if (!plan || registry.get(askedAtom(folder)) !== asked) return
    registry.update(leftOutAtom(folder), (keys) => keysAfter(keys, undo, plan.files))
  }
}
