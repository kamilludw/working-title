import { statfsSync } from 'node:fs'

/** Not even enough to start: Electron and SQLite both make files for that, and only say that they can't. */
const NEEDED = 1024 * 1024

/** Whether the disk that `folder` is on is as good as full. */
export const hasNoRoom = (folder: string) => {
  try {
    const { bavail, bsize } = statfsSync(folder)
    return bavail * bsize < NEEDED
  } catch {
    return false
  }
}
