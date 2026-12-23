import type { Place } from '../shared/domain.ts'

type Open = (place: Place, path: string, line?: number) => void

let opener: Open | null = null

/**
 * Shows a file of a place in the Files panel, at a line (from 1) if given. `path` is relative to the place's folder, or
 * absolute and in it.
 */
export const openFile: Open = (place, path, line) => opener?.(place, path, line)

/** Says how files are opened, until the returned function is called. */
export const setOpener = (open: Open) => {
  opener = open
  return () => {
    if (opener === open) opener = null
  }
}
