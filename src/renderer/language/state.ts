import { Atom } from 'effect/reactivity'
import type { ReplaceResult, SearchMatch } from '../../shared/rpc/files.ts'

/** What an action found or changed, listed instead of the file tree while `query` is what is searched for. By folder. */
export const foundAtom = Atom.family((_folder: string) =>
  Atom.make<{
    readonly title: string
    readonly matches: ReadonlyArray<SearchMatch>
    /** Whether nothing can be missing. */
    readonly complete: boolean
    /** Files that should have changed too, and why they didn't. */
    readonly refused: ReplaceResult['refused']
    readonly query: string
    /** Takes back what is listed. */
    readonly undo?: () => void
  } | null>(null).pipe(Atom.keepAlive),
)

/** New names of files and folders that only move once the servers have said what has to change. By folder and old path. */
export const movingAtom = Atom.family((_folder: string) =>
  Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(Atom.keepAlive),
)

const shownNoteAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive)
let fading: ReturnType<typeof setTimeout> | undefined
/** Why a file has no servers, where a stranger's code is checked out. */
export const FROM_FORK = 'From a fork: language servers and formatting are off.'
/** A word about the last action, for a moment. */
export const noteAtom = Atom.writable(
  (get) => get(shownNoteAtom),
  (context, note: string | null) => {
    clearTimeout(fading)
    context.set(shownNoteAtom, note)
    if (note !== null) fading = setTimeout(() => context.set(shownNoteAtom, null), 5_000)
  },
)

/** The fixes to choose from. */
export const fixesAtom = Atom.make<ReadonlyArray<{ readonly title: string; readonly apply: () => void }> | null>(
  null,
).pipe(Atom.keepAlive)

/** Goes up when the servers of a folder have to be started again. */
export const startsAtom = Atom.family((_folder: string) => Atom.make(0).pipe(Atom.keepAlive))
