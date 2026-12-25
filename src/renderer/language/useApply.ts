import type { EditorState, Text } from '@codemirror/state'
import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { applyChanges, changedLines, toChanges } from '../../shared/edits.ts'
import type { SearchMatch } from '../../shared/rpc/files.ts'
import type { Applied, Edits } from '../../shared/rpc/language.ts'
import { errorAtom, useCall } from '../call.ts'
import { baseOf } from '../files/buffer.ts'
import { countOf } from '../files/FileSearch.tsx'
import { backFrom, type Step, useReplace } from '../files/replacing.ts'
import { browsingAtom, bufferAtom, folderAtom, queryAtom, unsavedAtom } from '../files/state.ts'
import type { Buffers } from '../files/useBuffers.ts'
import { openDocuments } from './documents.ts'
import { foundAtom, noteAtom } from './state.ts'

const INCOMPLETE = ', may be incomplete'

/** Does what language servers propose, and lists it. */
export const useApply = (place: Place, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const replace = useReplace(place, buffers)
  const latest = useRef(replace)
  latest.current = replace
  return useMemo(() => {
    const folder = registry.get(folderAtom(place))
    const say = (note: string | null) => registry.set(noteAtom, note)
    const list = (title: string, matches: ReadonlyArray<SearchMatch>, complete: boolean, undo?: () => void) => {
      registry.set(foundAtom(folder), {
        title: `${title}: ${countOf(matches)}${complete ? '' : INCOMPLETE}`,
        matches,
        query: registry.get(queryAtom),
        ...(undo && { undo }),
      })
      registry.set(browsingAtom, true)
    }

    /** What the servers are asked about, besides the files on disk. */
    const openTexts = () =>
      new Map([...openDocuments.keys()].map((file) => [file, registry.get(bufferAtom(file))?.doc]))
    /** Changes open files in their editors and the others on disk. `asked` has the texts that the edits are for. */
    const apply = async (
      { askedAt, files }: Edits,
      title: string,
      asked: ReturnType<typeof openTexts>,
      complete = true,
      /** What else Undo has to take back, after the edits. */
      alsoUndo?: () => void,
    ) => {
      const plans = files.map(({ edits, path }) => {
        const file = `${folder}/${path}`
        const doc = registry.get(bufferAtom(file))?.doc
        // Not by what is open now: a file that has just moved is about to be.
        const isOpen = asked.has(file) && doc !== undefined
        const changes = isOpen && doc ? toChanges(doc.toString(), edits) : []
        const isOther = isOpen ? asked.get(file) !== doc : registry.get(unsavedAtom(file))
        return {
          path,
          file,
          edits,
          doc,
          isOpen,
          changes: isOther ? null : changes,
          wasSaved: !registry.get(unsavedAtom(file)),
        }
      })
      const other = plans.find(({ changes }) => changes === null)
      if (other) return say(`${other.path} has changed, so nothing was done. Try again.`)
      const [here, onDisk] = [plans.filter(({ isOpen }) => isOpen), plans.filter(({ isOpen }) => !isOpen)]
      let written: ReadonlyArray<Applied> = []
      if (onDisk.length > 0) {
        const edits = { askedAt, files: onDisk.map(({ edits, path }) => ({ edits, path })) }
        const done = await call((client) =>
          Effect.tap(client('ApplyEdits', { place, edits }), (applied) => Effect.sync(() => (written = applied))),
        )
        if (!done) return
      }
      const lines = written.flatMap(({ lines }) => lines)
      const undo = written.map((step): Step => backFrom(step, { _tag: 'Disk', version: step.version }))
      const saving: Array<Promise<unknown>> = []
      for (const { changes, doc, file, path, wasSaved } of here) {
        if (!changes || !doc) continue
        if (registry.get(bufferAtom(file))?.doc !== doc) {
          registry.set(errorAtom, `${path} changed meanwhile, so it was left as it is.`)
          continue
        }
        const step = { path, changes, olds: changes.map(({ from, to }) => doc.sliceString(from, to)) }
        buffers.edit(path, [...changes])
        lines.push(...changedLines(path, applyChanges(doc.toString(), changes), changes))
        const now = registry.get(bufferAtom(file))
        const finish = (isSaved: boolean) => {
          const version = isSaved && now ? versionWith(registry.get(bufferAtom(file)), now.doc) : null
          if (version !== null) undo.push(backFrom(step, { _tag: 'Disk', version }))
          else if (now) undo.push(backFrom(step, { _tag: 'Editor', doc: now.doc }))
        }
        // The others are on disk too.
        if (wasSaved) saving.push(buffers.save(path).then(finish))
        else finish(false)
      }
      await Promise.all(saving)
      // What isn't on screen has no ⌘Z.
      const isListed = files.length > 1 || onDisk.length > 0
      say(isListed ? null : `${title}${complete ? '' : INCOMPLETE}`)
      if (isListed)
        list(title, lines, complete, () => {
          registry.set(foundAtom(folder), null)
          void latest.current(undo, 'undid').then(alsoUndo)
        })
    }
    return { apply, list, openTexts, say }
  }, [registry, call, place, buffers])
}

/** The version of a file that was saved with this text. Null when something else has been read since. */
const versionWith = (buffer: EditorState | null, doc: Text) => {
  const base = buffer && baseOf(buffer)
  return base?.text?.eq(doc) ? base.version : null
}
