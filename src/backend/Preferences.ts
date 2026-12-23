import { Context, Effect, Layer, Option, Schema, Semaphore, type Stream, SubscriptionRef } from 'effect'
import { DEFAULT_PREFERENCES, type PreferenceChanges, Preferences as Schemas } from '../shared/preferences.ts'
import { Store } from './Store.ts'

const decode = Schema.decodeUnknownOption(Schemas)

/** An area that can't be read, say from a newer version of the app, has its defaults. */
const from = (stored: ReadonlyArray<{ readonly key: string; readonly value: string }>) => {
  let read = DEFAULT_PREFERENCES
  for (const { key, value } of stored) {
    const area = { ...(DEFAULT_PREFERENCES as Record<string, object>)[key], ...JSON.parse(value) }
    read = Option.getOrElse(decode({ ...read, [key]: area }), () => read)
  }
  return read
}

/** What the user chose for the whole app, one row for each area. */
export class Preferences extends Context.Service<
  Preferences,
  {
    readonly current: Effect.Effect<Schemas>
    readonly changes: Stream.Stream<Schemas>
    readonly set: (changes: PreferenceChanges) => Effect.Effect<void>
  }
>()('hearthside/backend/Preferences') {
  static readonly layer = Layer.effect(
    Preferences,
    Effect.gen(function* () {
      const store = yield* Store
      const preferences = yield* SubscriptionRef.make(from(yield* store.settings))
      const saving = yield* Semaphore.make(1)
      return Preferences.of({
        current: SubscriptionRef.get(preferences),
        changes: SubscriptionRef.changes(preferences),
        set: Effect.fn('Preferences.set')(function* (changes) {
          for (const [key, value] of Object.entries(changes)) yield* store.saveSetting(key, JSON.stringify(value))
          yield* SubscriptionRef.update(preferences, (all) => ({ ...all, ...changes }))
        }, saving.withPermit),
      })
    }),
  )
}
