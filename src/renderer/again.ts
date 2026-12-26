import { Effect, Stream } from 'effect'
import type { Atom } from 'effect/reactivity'

/** In milliseconds. A Mac that is so busy that git takes too long shouldn't be kept busy by asking. */
const REST = 10_000

const waiting = new Set<() => void>()
/** Ends that rest: the user has just done something, and waits to see it. */
export const askNow = () => {
  for (const ask of [...waiting]) ask()
}

/**
 * Follows `stream` in an atom, and from its start again a while after it failed: a slow or broken git ends a stream for
 * good. The atom keeps the failure, with the value from before it, until there is a new one.
 */
export const again =
  <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  (get: Atom.AtomContext) =>
    Stream.tapError(stream, () =>
      Effect.sync(() => {
        const ask = () => get.refreshSelf()
        const timer = setTimeout(ask, REST)
        waiting.add(ask)
        get.addFinalizer(() => {
          clearTimeout(timer)
          waiting.delete(ask)
        })
      }),
    )
