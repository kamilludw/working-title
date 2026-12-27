import { mkdirSync, rmSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parentPort, threadId, workerData } from 'node:worker_threads'
import type { Changed, Watching } from './folderEvents.ts'

const { isDeep, paths } = workerData as Watching
const tell = (changed: Changed) => parentPort?.postMessage(changed)
const listen = (path: string, isDeep: boolean, heard: (name: string | null) => void) => {
  try {
    const watcher = watch(path, { recursive: isDeep }, (_, name) => heard(name))
    watcher.on('error', () => watcher.close())
  } catch {
    // It is gone. Then there is nothing to tell: whoever wants to read it finds out.
  }
}
for (const path of paths) listen(path, isDeep, (name) => tell({ path, name }))

/**
 * macOS begins a moment after `watch` returns, a longer one while many files change, and doesn't say what it missed. It
 * has begun once it tells of a file of our own, as it watches all folders of a thread together. That one stays watched:
 * to end it would begin all anew.
 */
const PROBES = join(tmpdir(), 'hearthside-watch')
const probe = `${process.pid}-${threadId}`
/** Then it is no use, as where nothing can be written. */
let triesLeft = 100
const tryOnce = () => {
  triesLeft--
  try {
    writeFileSync(join(PROBES, probe), '')
  } catch {
    triesLeft = 0
  }
  if (triesLeft === 0) begin()
}
const trying = setInterval(tryOnce, 20)
let hasBegun = false
const begin = () => {
  if (hasBegun) return
  hasBegun = true
  clearInterval(trying)
  rmSync(join(PROBES, probe), { force: true })
  parentPort?.postMessage('Ready')
}
try {
  mkdirSync(PROBES, { recursive: true })
} catch {}
listen(PROBES, false, (name) => name === probe && begin())
