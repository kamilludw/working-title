import { Worker } from 'node:worker_threads'
import { Effect } from 'effect'

export interface Watching {
  readonly paths: ReadonlyArray<string>
  /** Also what is in the folders below. */
  readonly isDeep: boolean
}
export interface Changed {
  /** One of those that are watched. */
  readonly path: string
  /** Relative to `path`. Null when anything may have changed. */
  readonly name: string | null
}

/** The build has it beside the backend, under the same name. */
const WORKER = new URL(import.meta.url.endsWith('.ts') ? 'watchWorker.ts' : 'watchWorker.js', import.meta.url)

/**
 * Tells what changes in some folders. It watches once this returns. In a thread of its own: macOS gives all that one
 * thread watches in one stream, and each folder that comes or goes starts that anew, without what was on its way.
 */
export const watchFolders = Effect.fnUntraced(function* (watching: Watching, onChange: (changed: Changed) => void) {
  const run = Effect.runForkWith(yield* Effect.context<never>())
  yield* Effect.acquireRelease(
    Effect.callback<Worker>((resume) => {
      const worker = new Worker(WORKER, { workerData: watching })
      worker.on('message', (said: Changed | 'Ready') => {
        if (said === 'Ready') resume(Effect.succeed(worker))
        else onChange(said)
      })
      worker.on('error', (error) => {
        run(Effect.logError('folders are no longer watched', error))
        resume(Effect.succeed(worker))
        for (const path of watching.paths) onChange({ path, name: null })
      })
    }),
    (worker) =>
      Effect.sync(() => {
        // What is on its way still arrives.
        worker.removeAllListeners('message')
        void worker.terminate()
      }),
  )
})
