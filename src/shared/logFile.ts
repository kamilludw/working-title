import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const MAX = 1024 * 1024

export const logFileIn = (dataDir: string) => join(dataDir, 'logs', 'backend.log')

/**
 * Adds a line to the log. A full one is kept as `.old`, in place of the one before it. At once, as the process may be
 * about to end. Main writes here too, so nothing about the file is remembered.
 */
export const appendToLog = (file: string, text: string, max = MAX) => {
  const line = `${new Date().toISOString()} ${text}\n`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    if (size > 0 && size + Buffer.byteLength(line) > max) renameSync(file, `${file}.old`)
    appendFileSync(file, line, { mode: 0o600 })
  } catch {
    // Nobody can be told: this is what tells.
  }
}
