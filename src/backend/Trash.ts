import { Context, Deferred, Effect, Layer } from 'effect'
import { Rejected } from '../shared/rejected.ts'

/** Moves files to the user's Trash, which only the main process can. */
export class Trash extends Context.Service<Trash, { readonly put: (path: string) => Effect.Effect<void, Rejected> }>()(
  'hearthside/backend/Trash',
) {
  static readonly layer = Layer.sync(Trash, () => {
    const waiting = new Map<number, Deferred.Deferred<void, Rejected>>()
    let count = 0
    process.parentPort.on('message', ({ data }) => {
      if (typeof data?.trashed !== 'number') return
      const done = waiting.get(data.trashed)
      if (done) Deferred.doneUnsafe(done, data.problem ? new Rejected({ message: data.problem }) : Effect.void)
      waiting.delete(data.trashed)
    })
    return Trash.of({
      put: (path) =>
        Effect.gen(function* () {
          const id = count++
          const done = yield* Deferred.make<void, Rejected>()
          waiting.set(id, done)
          process.parentPort.postMessage({ trash: path, id })
          yield* Deferred.await(done)
        }),
    })
  })
}
