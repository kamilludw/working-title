import { Effect, type Fiber, Schedule, Stream } from 'effect'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import { hear, MOST_FOUND, type Said } from '../bringIn/said.ts'
import { type Found, ProviderError, type Sought } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'
import * as History from './askHistory.ts'

/** How often in a row it may fail at the very first, before that says that it can read nothing at all. */
const MOST_FAILURES = 3

interface Library {
  /** `at` is when the conversation was last used as it was read. */
  readonly said: Map<ConversationId, { readonly at: number; readonly said: ReadonlyArray<Said> }>
  reading: Fiber.Fiber<void, ProviderError> | null
}

/**
 * Claude has no search. So what was said is read once, kept in memory only, and read again where it changed. That is
 * some 0.3% of its files. `read` is the worker's.
 */
export const makeSearch = Effect.fnUntraced(function* (read: typeof History.hear = History.hear) {
  const scope = yield* Effect.scope
  /** By the folder of the account. */
  const libraries = new Map<string, Library>()

  const readAll = Effect.fnUntraced(function* (missing: ReadonlyArray<Sought>, { said }: Library, env: Env) {
    let left = missing
    let failures = 0
    while (left.length > 0) {
      const dates = new Map(left.map(({ at, id }) => [id, at]))
      const count = yield* read(
        left.map(({ id }) => id),
        env,
        (id, texts) => said.set(id, { at: dates.get(id) ?? 0, said: texts }),
      )
      failures = count === 0 ? failures + 1 : 0
      if (failures === MOST_FAILURES)
        return yield* new ProviderError({ message: 'Claude’s conversations could not be read.' })
      const tooMuch = left[count]
      if (tooMuch) said.set(tooMuch.id, { at: tooMuch.at, said: [] })
      left = left.slice(count + 1)
    }
  })

  return (words: ReadonlyArray<string>, among: ReadonlyArray<Sought>, folder: string, env: Env) => {
    const library = libraries.get(folder) ?? { said: new Map(), reading: null }
    libraries.set(folder, library)
    const { said } = library
    const look = Effect.gen(function* () {
      const missing = among.filter(({ at, id }) => (said.get(id)?.at ?? 0) < at)
      const ended = library.reading?.pollUnsafe()
      if (ended) {
        library.reading = null
        if (missing.length > 0) yield* ended
      }
      // Goes on when nobody waits for it any more, or it would begin anew with each letter.
      if (missing.length > 0) library.reading ??= yield* Effect.forkIn(readAll(missing, library, env), scope)
      const found = among.flatMap(({ id, names }) => {
        const heard = hear(said.get(id)?.said ?? [], names, words)
        return heard ? { ...heard, id } : []
      })
      return { found: found.slice(0, MOST_FOUND + 1), cut: false, reading: missing.length > 0 } satisfies Found
    })
    if (words.length === 0) return Stream.fromEffect(look)
    return Stream.fromEffectSchedule(look, Schedule.spaced('300 millis')).pipe(
      Stream.takeUntil(({ reading }) => !reading),
    )
  }
})
