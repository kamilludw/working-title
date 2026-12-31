import { Clock, Effect, Layer, Schedule } from 'effect'
import type { AccountId } from '../shared/domain.ts'
import { Accounts } from './Accounts.ts'
import { Drivers } from './Driver.ts'
import { Store, type ThreadRow } from './Store.ts'

/** Claude deletes what was quiet for 30 days. The ten between are for days on which the app isn't open. */
const QUIET = 20 * 86_400_000

/** Every conversation that a chat can still go on from, with whose it is. */
export const conversationsOf = ({
  away,
  copyOf,
  providerThreadId,
  providerThreadOf,
  short,
  wholes,
}: Pick<ThreadRow, 'away' | 'copyOf' | 'providerThreadId' | 'providerThreadOf' | 'short' | 'wholes'>) =>
  [
    { account: providerThreadOf, id: providerThreadId },
    { account: providerThreadOf, id: short?.providerThreadId },
    { account: copyOf?.account, id: copyOf?.providerThreadId },
    ...Object.entries(away).map(([account, { providerThreadId: id }]) => ({ account: account as AccountId, id })),
    ...wholes.map(({ account, providerThreadId: id }) => ({ account, id })),
  ].flatMap(({ account, id }) => (account && id ? [{ account, id }] : []))

/** Keeps the agents' conversations for as long as their chats are there, also those that are put away. */
export const KeepConversations = Layer.effectDiscard(
  Effect.gen(function* () {
    const accounts = yield* Accounts
    const drivers = yield* Drivers
    const store = yield* Store
    const keep = Effect.gen(function* () {
      const quietSince = (yield* Clock.currentTimeMillis) - QUIET
      const all = (yield* store.threads).flatMap(conversationsOf)
      for (const account of yield* accounts.all) {
        const ids = all.flatMap((one) => (one.account === account.id ? [one.id] : []))
        if (ids.length === 0) continue
        yield* (drivers[account.provider].keep?.(ids, quietSince, yield* accounts.home(account)) ?? Effect.void).pipe(
          Effect.catchCause((cause) => Effect.logWarning('conversations were not kept', cause)),
        )
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning('conversations were not kept', cause)))
    // Not while the app starts.
    yield* Effect.forkScoped(Effect.delay(Effect.repeat(keep, Schedule.spaced('1 day')), '2 minutes'))
  }),
)
