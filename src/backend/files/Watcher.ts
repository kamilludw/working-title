import { type FSWatcher, watch } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { Context, Effect, Layer, PubSub, Queue, RcMap, type Scope, Stream } from 'effect'
import { isInside } from './paths.ts'

/** Whether something at `changed` can mean that `path` is different now. */
export const concerns = (changed: string, path: string) =>
  changed === '' || changed === path || path.startsWith(`${changed}/`)

/**
 * What changes elsewhere are about something at `path` too, which may be a link, or have other capitals or accents than
 * on disk. `names` are those that the disk tells of it, relative to `root`, as they were at the last `look`.
 */
export const following = Effect.fnUntraced(function* (root: string, path: string) {
  /** Only for what is outside `root`. Not what is below that folder: it can be the home folder. */
  let outer: { readonly folder: string; readonly watcher: FSWatcher } | null = null
  let real = path
  const changes = yield* Queue.unbounded<ReadonlyArray<string>>()
  const watchOuter = (folder: string | null, from: string) => {
    if (outer?.folder === folder) return
    outer?.watcher.close()
    outer = null
    if (folder === null) return
    const watcher = watch(folder, (_, name) => {
      Queue.offerUnsafe(changes, [name === null ? '' : relative(from, join(folder, name))])
    })
    watcher.on('error', () => watcher.close())
    outer = { folder, watcher }
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => watchOuter(null, root)))
  return {
    names: () => [path, real],
    /** In folders outside `root`. */
    changes: Stream.fromQueue(changes),
    look: Effect.promise(async (signal) => {
      try {
        const [from, to] = [await realpath(root), await realpath(join(root, path))]
        real = relative(from, to)
        const isFolder = (await stat(to)).isDirectory()
        // Nobody would close it any more.
        if (signal.aborted) return
        watchOuter(isInside(from, to) ? null : isFolder ? to : dirname(to), from)
      } catch {
        // It is gone for now, and may come back where it was.
      }
    }),
  }
})

/** Tells what changes on disk below a folder. */
export class Watcher extends Context.Service<
  Watcher,
  {
    /**
     * Relative paths, a few at a time. `''` when anything may have changed. It watches as soon as this returns, so that
     * nothing is missed between looking at the folder and listening.
     */
    readonly changes: (folder: string) => Effect.Effect<Stream.Stream<ReadonlyArray<string>>, never, Scope.Scope>
  }
>()('hearthside/backend/files/Watcher') {
  static readonly layer = Layer.effect(
    Watcher,
    Effect.gen(function* () {
      const watched = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (folder: string) {
          const changes = yield* PubSub.unbounded<string>()
          yield* Effect.acquireRelease(
            Effect.try(() => {
              const watcher = watch(
                folder,
                { recursive: true },
                (_, path) => void PubSub.publishUnsafe(changes, path ?? ''),
              )
              watcher.on('error', () => watcher.close())
              return watcher
            }),
            (watcher) => Effect.sync(() => watcher.close()),
            // A folder that is gone: whoever wants to read it finds out.
          ).pipe(Effect.ignore)
          return changes
        }),
        idleTimeToLive: '10 seconds',
      })
      return Watcher.of({
        changes: (folder) =>
          RcMap.get(watched, folder).pipe(
            Effect.flatMap(PubSub.subscribe),
            Effect.map((subscription) =>
              Stream.groupedWithin(Stream.fromSubscription(subscription), 1_000, '100 millis'),
            ),
          ),
      })
    }),
  )
}
