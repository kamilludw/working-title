import { watch } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import type { Changed, Watching } from './folderEvents.ts'

const { isDeep, paths } = workerData as Watching
const tell = (changed: Changed) => parentPort?.postMessage(changed)
for (const path of paths) {
  try {
    const watcher = watch(path, { recursive: isDeep }, (_, name) => tell({ path, name }))
    watcher.on('error', () => watcher.close())
  } catch {
    // It is gone. Then there is nothing to tell: whoever wants to read it finds out.
  }
}
parentPort?.postMessage('Ready')
