import { isolateHistory } from '@codemirror/commands'
import type { EditorState, Text, TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { RegistryContext, useAtomSet } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext, useMemo } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Change } from '../../shared/edits.ts'
import type { FileContent, FileNow } from '../../shared/rpc/files.ts'
import { errorAtom, useCall } from '../call.ts'
import { baseOf, bufferOf, type Disk, GONE, isUnsaved, keepMine, meet, renamed, saved, takeTheirs } from './buffer.ts'
import { bringOut, bufferAtom, comparedAtom, folderAtom, inHalf, tabsAtom, unsavedAtom } from './state.ts'
import { allOpen, close, forget, isIn, move, movedPath, nameOf, type Side, show, sideOf } from './tabs.ts'

/**
 * The editor on screen, by the absolute path of its file: with two, the one in the half where the user works. It has to
 * make every change of its buffer itself.
 */
export const views = new Map<string, EditorView>()
/** How ⌘S saves a file on screen, by `inHalf`: formatted first, if the user wants that. */
export const savers = new Map<string, () => Promise<boolean>>()
/** Files that are being saved, with what was read from the disk meanwhile. */
const saving = new Map<string, FileNow | null>()
/** The last save of each file, and whether it got to the disk. */
const saves = new Map<string, Promise<boolean>>()
/** The app's last write to each file that its text here takes into account. */
const writeNumbers = new Map<string, number>()

const diskOf = (content: FileContent): Disk => {
  if (content._tag === 'Text') return content
  if (content._tag === 'Missing') return GONE
  return { text: null, version: null, why: content._tag === 'Image' ? 'Not a text file.' : content.why }
}

/** What can happen to the open files of a place. */
export const useBuffers = (place: Place) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const setError = useAtomSet(errorAtom)
  return useMemo(() => {
    const fileOf = (path: string) => `${registry.get(folderAtom(place))}/${path}`
    const tabs = () => tabsAtom(registry.get(folderAtom(place)))
    const change = (file: string, make: (buffer: EditorState) => TransactionSpec | null) => {
      const buffer = registry.get(bufferAtom(file))
      const spec = buffer && make(buffer)
      if (!spec) return
      const view = views.get(file)
      if (view) view.dispatch(spec)
      else registry.set(bufferAtom(file), buffer.update(spec).state)
    }

    /** Takes in what the disk has. */
    const read = (path: string, now: FileNow) => {
      const file = fileOf(path)
      // It was on its way when the app wrote something else. As news it would undo that, and take its place in the history.
      if (now.writeNumber < (writeNumbers.get(file) ?? 0)) return
      if (saving.has(file)) return void saving.set(file, now)
      writeNumbers.set(file, now.writeNumber)
      const buffer = registry.get(bufferAtom(file))
      const disk = diskOf(now.content)
      if (!buffer) {
        if (disk.text !== null) registry.set(bufferAtom(file), bufferOf(nameOf(path), disk))
      } else if (disk.text === null && !isUnsaved(buffer)) registry.set(bufferAtom(file), null)
      else change(file, (buffer) => meet(buffer, disk))
    }

    /** Whether the text as it is now got to the disk. */
    const save = (path: string): Promise<boolean> => {
      const file = fileOf(path)
      // What was typed since goes after it. Not when that was refused: the user hasn't seen yet what is there now.
      const running = saving.has(file) && saves.get(file)
      if (running) return running.then((isSaved) => isSaved && save(path))
      const mine = write(path)
      saves.set(file, mine)
      return mine
    }
    const write = async (path: string) => {
      const file = fileOf(path)
      const buffer = registry.get(bufferAtom(file))
      if (!buffer || !isUnsaved(buffer)) return true
      saving.set(file, null)
      const refused: Array<FileNow> = []
      const { style, version } = baseOf(buffer)
      const sent = await call((client) =>
        client('SaveFile', { place, path, text: buffer.doc.toString(), version, style }).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result._tag === 'Saved') {
                writeNumbers.set(file, result.writeNumber)
                change(file, (now) => saved(now, buffer, result.version))
              } else refused.push(result.now)
            }),
          ),
        ),
      )
      const meanwhile = saving.get(file) ?? null
      saving.delete(file)
      // What was seen meanwhile comes last: if it is the older one, its number tells.
      for (const now of [...refused, meanwhile]) if (now) read(path, now)
      const left = registry.get(bufferAtom(file))
      if (refused.some(({ content }) => content._tag !== 'Text' && content._tag !== 'Missing'))
        setError(`${path} is no longer a text file, so it was not saved.`)
      // For another text, the file itself asks what to do, unless both could be merged.
      else if (refused.length > 0 && left && isUnsaved(left) && !baseOf(left).theirs)
        setError(`${path} changed on disk too. The editor has both changes now: save again.`)
      return sent && refused.length === 0
    }

    /** As ⌘S does. A file that isn't on screen is saved as it is. */
    const saveAsUser = (path: string) => {
      const file = fileOf(path)
      const saver = savers.get(inHalf('left', file)) ?? savers.get(inHalf('right', file))
      return saver?.() ?? save(path)
    }

    /** Or the file would still be compared when it is opened again. */
    const endComparison = (side: Side, path: string) => registry.set(comparedAtom(inHalf(side, fileOf(path))), null)
    const forgetFile = (path: string) => {
      endComparison('left', path)
      endComparison('right', path)
      registry.update(tabs(), (tabs) => forget(tabs, path))
      registry.set(bufferAtom(fileOf(path)), null)
    }
    /** In this half only when the other one still has it, and its text. Says whether that was so. */
    const closeHere = (path: string) => {
      const now = registry.get(tabs())
      if (!now.other?.open.includes(path)) return false
      endComparison(sideOf(now), path)
      registry.set(tabs(), close(now, path))
      return true
    }
    /** Asks what to do with unsaved text first. */
    const closeFile = async (path: string) => {
      if (closeHere(path)) return
      const buffer = registry.get(bufferAtom(fileOf(path)))
      if (buffer && isUnsaved(buffer)) {
        const answer = await window.bridge.confirmCloseFile(nameOf(path))
        if (answer === 'cancel') return
        // Whatever is in the way is told there. What was typed meanwhile is in the way too.
        if (answer === 'save' && (!(await saveAsUser(path)) || registry.get(unsavedAtom(fileOf(path)))))
          return bringOut(registry, registry.get(folderAtom(place)), path)
      }
      forgetFile(path)
    }

    return {
      read,
      save,
      saveAsUser,
      close: closeFile,
      /** All of this half, or all but one. Those with text that isn't saved stay, for the user to decide about. */
      closeAll: (except: string | null) => {
        for (const path of registry.get(tabs()).open)
          if (path !== except && !closeHere(path) && !registry.get(unsavedAtom(fileOf(path)))) forgetFile(path)
        if (except !== null) registry.update(tabs(), (tabs) => show(tabs, except))
      },
      /** Can be undone. Does nothing, and says so, when the text isn't the one any more that `changes` are for. */
      edit: (path: string, of: Text, changes: ReadonlyArray<Change>) => {
        const isThat = registry.get(bufferAtom(fileOf(path)))?.doc.eq(of) === true
        if (isThat) change(fileOf(path), () => ({ changes, annotations: isolateHistory.of('full') }))
        return isThat
      },
      /** The user's text stays, and replaces the other version when it is saved. */
      keepMine: (path: string) =>
        change(fileOf(path), (buffer) => {
          const { theirs } = baseOf(buffer)
          return theirs && keepMine(theirs)
        }),
      /** Undo brings the user's text back, unless there is no text any more. */
      takeTheirs: (path: string) => {
        const file = fileOf(path)
        const buffer = registry.get(bufferAtom(file))
        const theirs = buffer && baseOf(buffer).theirs
        if (!theirs) return
        if (theirs.text !== null) change(file, (buffer) => takeTheirs(buffer, theirs))
        else if (theirs.why === null) forgetFile(path)
        // Then what is there shows, or why it can't.
        else registry.set(bufferAtom(file), null)
      },
      /** Whether something can be moved to `to`. A deleted file can still have unsaved text there, and that would be lost. */
      isFree: (to: string) => {
        const unsaved = allOpen(registry.get(tabs())).find(
          (path) => isIn(path, to) && registry.get(unsavedAtom(fileOf(path))),
        )
        if (unsaved !== undefined) setError(`${unsaved} is still open with unsaved text.`)
        return unsaved === undefined
      },
      /** After a file or folder got another path. */
      moved: (from: string, to: string) => {
        for (const path of allOpen(registry.get(tabs())).filter((path) => isIn(path, from))) {
          const [old, now] = [fileOf(path), fileOf(movedPath(path, from, to))]
          const buffer = registry.get(bufferAtom(old))
          if (!buffer) continue
          registry.set(bufferAtom(now), renamed(buffer, nameOf(now)))
          registry.set(bufferAtom(old), null)
        }
        registry.update(tabs(), (tabs) => move(tabs, from, to))
      },
      /** After a file or folder was removed. Files with unsaved text stay open: it is nowhere else. */
      removed: (from: string) => {
        for (const path of allOpen(registry.get(tabs())).filter((path) => isIn(path, from))) {
          const buffer = registry.get(bufferAtom(fileOf(path)))
          if (!buffer || !isUnsaved(buffer)) forgetFile(path)
        }
      },
    }
  }, [registry, call, setError, place])
}
export type Buffers = ReturnType<typeof useBuffers>
