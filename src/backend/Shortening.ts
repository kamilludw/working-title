import { Clock, Effect, Layer, Option, Schedule, Stream } from 'effect'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { limitNear } from '../shared/limits.ts'
import { Preferences } from './Preferences.ts'
import { isDue } from './shortened.ts'
import { Threads } from './Threads.ts'
import { modelName } from './weekUse.ts'

/** Has a copy of each long chat of Claude's shortened just before its cache is over, if the user has switched that on. */
export const Shortening = Layer.effectDiscard(
  Effect.gen(function* () {
    const preferences = yield* Preferences
    const threads = yield* Threads
    /** The end of the last turn for which it was tried, by chat: once is enough. */
    const tried = new Map<ThreadId, number | null>()
    /** Not without a plan, as then Claude keeps what it has read for five minutes only, nor with the last tenth of one. */
    const maySpend = Effect.fnUntraced(function* ({ account, projectId, settings }: Thread, now: number) {
      const limits = yield* threads.usage(account)
      if (limits.length === 0) return false
      const isForAll = limits.every(({ model }) => model === null)
      const model = isForAll ? null : modelName(yield* threads.listModels(projectId, account), settings)
      return limitNear(limits, model, now) === null
    })
    const look = Effect.gen(function* () {
      if (!(yield* preferences.current).shortening.on) return
      const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      const now = yield* Clock.currentTimeMillis
      for (const thread of workspace.threads) {
        const { id, worked } = thread
        const end = worked?.to ?? null
        if (!isDue(thread, now) || tried.get(id) === end) continue
        tried.set(id, end)
        yield* Effect.gen(function* () {
          if (yield* maySpend(thread, now)) yield* threads.shorten(id)
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning('no copy of a chat was shortened', cause)),
          Effect.forkScoped,
        )
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning('no chat was looked at to shorten it', cause)))
    yield* Effect.forkScoped(Effect.repeat(look, Schedule.spaced('1 minute')))
  }),
)
