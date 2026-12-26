import { Effect, Semaphore } from 'effect'

const turns = new Map<string, Semaphore.Semaphore>()
/** Git refuses to work twice at a time in one folder, so whatever changes something there waits for its turn. */
export const turnOf = (root: string) => {
  const turn = turns.get(root) ?? Semaphore.makeUnsafe(1)
  turns.set(root, turn)
  return turn
}

const listeners = new Map<string, Set<() => void>>()
/** Calls `hear` after everything that the app did in a folder itself. */
export const listen = (root: string, hear: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const others = listeners.get(root) ?? new Set()
      listeners.set(root, others.add(hear))
      return others
    }),
    (others) =>
      Effect.sync(() => {
        others.delete(hear)
        if (others.size === 0) listeners.delete(root)
      }),
  )
/** Does something for the user when it is its turn, and then tells who listens, also if it failed halfway. */
export const inTurn =
  (root: string) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Semaphore.withPermit(turnOf(root)),
      Effect.ensuring(Effect.sync(() => listeners.get(root)?.forEach((hear) => void hear()))),
    )
