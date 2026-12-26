import { realpath, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { Context, Effect, Layer, PubSub, Queue, RcMap, type Scope, ScopedRef, Stream } from 'effect'
import { watchFolders } from '../folderEvents.ts'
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
  const outer = yield* ScopedRef.make<string | null>(() => null)
  let real = path
  const changes = yield* Queue.unbounded<ReadonlyArray<string>>()
  const watchOuter = (folder: string, from: string) =>
    Effect.as(
      watchFolders({ paths: [folder], isDeep: false }, ({ name }) => {
        Queue.offerUnsafe(changes, [name === null ? '' : relative(from, join(folder, name))])
      }),
      folder,
    )
  return {
    names: () => [path, real],
    /** In folders outside `root`. */
    changes: Stream.fromQueue(changes),
    look: Effect.gen(function* () {
      const [from, to] = yield* Effect.tryPromise(() => Promise.all([realpath(root), realpath(join(root, path))]))
      real = relative(from, to)
      const isFolder = yield* Effect.tryPromise(async () => (await stat(to)).isDirectory())
      const folder = isInside(from, to) ? null : isFolder ? to : dirname(to)
      if (folder === ScopedRef.getUnsafe(outer)) return
      yield* ScopedRef.set(outer, folder === null ? Effect.succeed(null) : watchOuter(folder, from))
      // It is gone for now, and may come back where it was.
    }).pipe(Effect.ignore),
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
          yield* watchFolders(
            { paths: [folder], isDeep: true },
            ({ name }) => void PubSub.publishUnsafe(changes, name ?? ''),
          )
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
