import { Atom } from 'effect/reactivity'
import type { SearchMatch } from '../../shared/rpc/files.ts'
import type { Edits } from '../../shared/rpc/language.ts'

/** What an action found or changed, listed instead of the file tree. By folder. */
export const foundAtom = Atom.family((_folder: string) =>
  Atom.make<{ readonly title: string; readonly matches: ReadonlyArray<SearchMatch> } | null>(null).pipe(Atom.keepAlive),
)

const shownNoteAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive)
let fading: ReturnType<typeof setTimeout> | undefined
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
export const fixesAtom = Atom.make<ReadonlyArray<{ readonly title: string; readonly edits: Edits }> | null>(null).pipe(
  Atom.keepAlive,
)

/** Goes up when the servers of a folder have to be started again. */
export const startsAtom = Atom.family((_folder: string) => Atom.make(0).pipe(Atom.keepAlive))
