import type { Place } from '../shared/domain.ts'

type Open = (place: Place, path: string, line?: number, column?: number) => void

let opener: Open | null = null

/**
 * Shows a file of a place in the Files panel, at a line and column (from 1) if given. `path` is relative to the place's folder, or
 * absolute and in it.
 */
export const openFile: Open = (place, path, line, column) => opener?.(place, path, line, column)

/** Says how files are opened, until the returned function is called. */
export const setOpener = (open: Open) => {
  opener = open
  return () => {
    if (opener === open) opener = null
  }
}
