import { Clock, Effect, Layer, Schedule } from 'effect'
import { dayOf } from '../shared/usage.ts'
import { backUpDaily } from './backup.ts'

/** Copies the database once a day, for as long as the app runs. */
export const DailyBackup = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      /** One that failed is not tried again all day. */
      let tried = ''
      const backUp = Effect.gen(function* () {
        const day = dayOf(new Date(yield* Clock.currentTimeMillis))
        if (day === tried) return
        tried = day
        yield* backUpDaily(filename, day)
      }).pipe(Effect.catchCause((cause) => Effect.logError('the database could not be copied', cause)))
      // Not while the app starts.
      yield* Effect.forkScoped(Effect.delay(Effect.repeat(backUp, Schedule.spaced('10 minutes')), '1 minute'))
    }),
  )
