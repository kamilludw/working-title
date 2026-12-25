import { Effect } from 'effect'

/**
 * Timers go by a clock that runs on while the Mac sleeps, and then all fire at once. So limits are counted in steps:
 * a sleep, however long, costs one at most.
 */
const STEP = 1_000

/** As `setTimeout`, for as long as the Mac is awake. Returns what cancels it. */
export const afterAwake = (ms: number, run: () => void) => {
  let left = ms
  let timer: ReturnType<typeof setTimeout>
  const step = () => {
    if (left <= 0) return run()
    timer = setTimeout(step, Math.min(STEP, left))
    left -= STEP
  }
  step()
  return () => clearTimeout(timer)
}

/** As `Effect.timeoutOrElse`, for as long as the Mac is awake. */
export const within = <A, E, R, B, E2, R2>(
  effect: Effect.Effect<A, E, R>,
  ms: number,
  orElse: () => Effect.Effect<B, E2, R2>,
): Effect.Effect<A | B, E | E2, R | R2> =>
  Effect.raceFirst(
    effect,
    Effect.gen(function* () {
      for (let left = ms; left > 0; left -= STEP) yield* Effect.sleep(Math.min(STEP, left))
      return yield* orElse()
    }),
  )
