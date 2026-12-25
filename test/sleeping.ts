import { Clock, Effect, Layer } from 'effect'

/** A Mac whose clock goes on while it sleeps, though its timers don't. Else it goes by the clock of the test. */
export const sleepingMac = Effect.map(Clock.Clock, (clock) => {
  let slept = 0
  const now = () => clock.currentTimeMillisUnsafe() + slept
  return {
    sleep: (ms: number) =>
      Effect.sync(() => {
        slept += ms
      }),
    layer: Layer.succeed(Clock.Clock, { ...clock, currentTimeMillisUnsafe: now, currentTimeMillis: Effect.sync(now) }),
  }
})
