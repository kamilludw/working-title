import type { Place } from '../shared/domain.ts'
import type { SearchMatch } from '../shared/rpc/files.ts'

/** A line as a list shows it, and what matters in it. */
export type Shown = Pick<SearchMatch, 'text' | 'ranges'>
type Open = (place: Place, path: string, line?: number, at?: number | Shown) => void

let opener: Open | null = null

/**
 * Shows a file of a place in the Files panel, at a line and column (from 1) if given. For a line of a list, `at` is what
 * that shows: it is selected, also when it is in another line by now. `path` is relative to the place's folder, or absolute
 * and in it.
 */
export const openFile: Open = (place, path, line, at) => opener?.(place, path, line, at)

/** Says how files are opened, until the returned function is called. */
export const setOpener = (open: Open) => {
  opener = open
  return () => {
    if (opener === open) opener = null
  }
}
