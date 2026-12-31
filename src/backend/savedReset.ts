import { randomUUID } from 'node:crypto'
import { Clock, Effect, Schedule, Schema, Semaphore } from 'effect'
import { type AccountId, isActive, type ThreadId } from '../shared/domain.ts'
import { continuesAt, counts, GO_ON, limitReached, resumesAt, stoppedBy } from '../shared/limits.ts'
import { Rejected } from '../shared/rejected.ts'
import type { UsedReset } from '../shared/rpc/usage.ts'
import { Accounts } from './Accounts.ts'
import { ResetAttempt } from './Driver.ts'
import { Store } from './Store.ts'
import { Threads } from './Threads.ts'
import { modelName } from './weekUse.ts'

/** `until`: when the limit that it was for ends anyway, if that is known. */
const Attempt = Schema.fromJsonString(
  Schema.NullOr(Schema.Struct({ ...ResetAttempt.fields, until: Schema.NullOr(Schema.Number) })),
)
/** The setting with a try whose end nobody knows. */
const attemptOf = (account: AccountId) => `reset:${account}`

/** Uses one of the resets that an account has saved, and goes on with a chat if that ended its limit. */
export const makeSavedReset = Effect.gen(function* () {
  const accounts = yield* Accounts
  const store = yield* Store
  const threads = yield* Threads
  const oneAtATime = yield* Semaphore.make(1)

  const look = Effect.fnUntraced(function* (account: AccountId, model: string | null) {
    const { allowed, limits, resets } = yield* accounts.usage(account)
    const now = yield* Clock.currentTimeMillis
    const its = limitReached(
      limits.filter((limit) => counts(limit, model)),
      now,
    )
    return {
      // The percentages can say that a limit is over while Codex still refuses.
      reached: allowed === false || its !== null,
      /** Whether no chat of the account is stopped, whatever its model. */
      isFree: allowed !== false && limitReached(limits, now) === null,
      until: its?.resetsAt ?? null,
      resets,
    }
  })

  const goOn = Effect.fnUntraced(function* (id: ThreadId) {
    const thread = yield* threads.findThread(id)
    // It may have gone on by itself meanwhile.
    if (!isActive(thread.state))
      yield* resumesAt(thread) === undefined ? threads.queueMessage(id, GO_ON, 'afterTurn') : threads.sendQueued(id)
    return 'goesOn' as const
  })

  const use = Effect.fnUntraced(function* (id: ThreadId): Effect.fn.Return<UsedReset, Rejected> {
    const thread = yield* threads.findThread(id)
    const { account, projectId, settings } = thread
    if (stoppedBy(thread)?._tag !== 'Limit')
      return yield* new Rejected({ message: 'No limit stops this chat any more.' })
    const model = modelName(yield* threads.listModels(projectId, account), settings)
    const before = yield* look(account, model)
    const name = attemptOf(account)
    // A later limit needs a new one.
    if (before.isFree) yield* store.saveSetting(name, 'null')
    if (!before.reached) return yield* goOn(id)

    const saved = (yield* store.settings).find(({ key }) => key === name)?.value ?? 'null'
    const last = yield* Schema.decodeEffect(Attempt)(saved).pipe(Effect.orDie)
    const isPast = last !== null && last.until !== null && continuesAt(last.until) <= (yield* Clock.currentTimeMillis)
    const earlier = isPast ? null : last
    if (!earlier && !before.resets) return 'noCredit'
    // A new key could cost a second one, so what may have been used already is tried again as it was, also after a crash.
    const attempt = earlier ?? { key: randomUUID(), creditId: before.resets?.first?.id ?? null, until: before.until }
    yield* store.saveSetting(name, JSON.stringify(attempt))
    const outcome = yield* accounts.useReset(account, attempt)
    yield* store.saveSetting(name, 'null')
    if (outcome === 'nothingToReset' || outcome === 'noCredit') return outcome

    // It may take a moment to show.
    const after = yield* look(account, model).pipe(
      Effect.repeat({ until: ({ reached }) => !reached, times: 2, schedule: Schedule.spaced('2 seconds') }),
      Effect.mapError(({ message }) => new Rejected({ message: `The reset was used, but: ${message}` })),
    )
    if (!after.reached) return yield* goOn(id)
    return outcome === 'alreadyRedeemed' ? 'usedBefore' : 'noEffect'
  })

  return {
    read: (account: AccountId) =>
      Effect.map(accounts.usage(account), ({ resets }) =>
        resets ? { count: resets.count, until: resets.first?.until ?? null } : null,
      ),
    use: (id: ThreadId) => oneAtATime.withPermit(use(id)),
  }
})
