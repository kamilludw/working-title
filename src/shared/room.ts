import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Not even enough to start: Electron and SQLite both make files for that, and only say that they can't. */
const NEEDED = 1024 * 1024

/** Whether the disk that `folder` is on is as good as full. Tried, as APFS speaks of free megabytes when nothing fits. */
export const hasNoRoom = (folder: string) => {
  const file = join(folder, 'room.tmp')
  try {
    try {
      writeFileSync(file, Buffer.alloc(NEEDED))
    } finally {
      rmSync(file, { force: true })
    }
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOSPC'
  }
}
