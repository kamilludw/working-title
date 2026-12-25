import { Clock, Effect, Schedule } from 'effect'

/** Everything here looks at least every 20 seconds, so after a longer gap the Mac has slept. */
const GAP = 45_000
const AWAKE = 60_000

/**
 * Later than 12 hours its moment has passed, and an agent that starts by itself would be a surprise. The two minutes
 * are for the wait after a sleep, which mustn't be what makes it late.
 */
export const LATE = 12 * 3_600_000 + 2 * 60_000

/**
 * Tells at each look whether the Mac is there to stay. It wakes for seconds in the night, which is too short for an
 * agent: what starts then is cut off, and its moment is spent. The start of the app counts as steady.
 */
export const makeSteady = () => {
  let last: number | null = null
  let since = Number.NEGATIVE_INFINITY
  return (now: number) => {
    // Backwards when the clock was set.
    if (last !== null && (now < last || now - last > GAP)) since = now
    last = now
    return now - since >= AWAKE
  }
}

/** The same as an effect, for what looks less often itself. */
export const watchSteady = Effect.gen(function* () {
  const look = Effect.map(Clock.currentTimeMillis, makeSteady())
  yield* Effect.forkScoped(Effect.repeat(look, Schedule.spaced('20 seconds')))
  return look
})
