import { Clock, Effect, Layer, Option, Schedule, Stream } from 'effect'
import { isActive } from '../shared/domain.ts'
import { dayOf } from '../shared/usage.ts'
import { backUpDaily } from './backup.ts'
import { Threads } from './Threads.ts'

/** Copies the database once a day, for as long as the app runs. */
export const DailyBackup = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const threads = yield* Threads
      /** One that failed is not tried again all day. */
      let tried = ''
      const backUp = Effect.gen(function* () {
        const day = dayOf(new Date(yield* Clock.currentTimeMillis))
        if (day === tried) return
        // Nothing else can be done meanwhile, which may take seconds.
        const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
        if (workspace.threads.some(({ state }) => isActive(state))) return
        tried = day
        yield* backUpDaily(filename, day)
      }).pipe(Effect.catchCause((cause) => Effect.logError('the database could not be copied', cause)))
      // Not while the app starts.
      yield* Effect.forkScoped(Effect.delay(Effect.repeat(backUp, Schedule.spaced('10 minutes')), '1 minute'))
    }),
  )
