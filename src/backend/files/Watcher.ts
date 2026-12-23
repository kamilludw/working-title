import { watch } from 'node:fs'
import { Context, Effect, Layer, PubSub, RcMap, type Scope, Stream } from 'effect'

/** Whether something at `changed` can mean that `path` is different now. */
export const concerns = (changed: string, path: string) =>
  changed === '' || changed === path || path.startsWith(`${changed}/`)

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
