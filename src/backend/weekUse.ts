import { Effect } from 'effect'
import type { Thread, UsageLimit } from '../shared/domain.ts'
import { weekOf } from '../shared/limits.ts'
import { Threads } from './Threads.ts'

/** What `weekOf` says of a chat's account and model. Also null when nobody knows within 10 seconds. */
export const makeWeekUse = Effect.gen(function* () {
  const threads = yield* Threads
  return Effect.fnUntraced(
    function* ({ account, projectId, settings }: Pick<Thread, 'account' | 'projectId' | 'settings'>, from: number) {
      const limits = yield* threads.usage(account)
      if (limits.every(({ model }) => model === null)) return weekOf(limits, null, from)
      const { defaults, models } = yield* threads.listModels(projectId, account)
      const model = models.find(({ id }) => id === (settings.model ?? defaults.model))
      return weekOf(limits, model?.name ?? null, from)
    },
    Effect.timeout('10 seconds'),
    Effect.catch(() => Effect.succeed<UsageLimit | null>(null)),
  )
})
export type WeekUse = Effect.Success<typeof makeWeekUse>
