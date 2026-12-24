import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Clock, Effect, Layer, Option, Schedule, Stream } from 'effect'
import { addDays } from '../shared/report.ts'
import { dayOf } from '../shared/usage.ts'
import { backUpDaily, newestDay } from './backup.ts'
import { Threads } from './Threads.ts'

/** Copies the database once a day, for as long as the app runs. */
export const DailyBackup = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const threads = yield* Threads
      /** One that failed is not tried again all day. */
      let tried = ''
      const backUp = Effect.gen(function* () {
        const now = new Date(yield* Clock.currentTimeMillis)
        const day = dayOf(now)
        if (day === tried) return
        // Nothing else can be done meanwhile, which may take seconds. Better that than no copy for two days.
        const { threads: chats } = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
        const newest = newestDay(yield* Effect.promise(() => readdir(dirname(filename))))
        const canWait = newest !== null && newest >= dayOf(addDays(now, -1))
        if (canWait && chats.some(({ state }) => state._tag === 'Starting' || state._tag === 'Running')) return
        tried = day
        yield* backUpDaily(filename, day)
      }).pipe(Effect.catchCause((cause) => Effect.logError('the database could not be copied', cause)))
      // Not while the app starts.
      yield* Effect.forkScoped(Effect.delay(Effect.repeat(backUp, Schedule.spaced('10 minutes')), '1 minute'))
    }),
  )
