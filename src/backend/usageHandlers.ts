import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { AccountUse, DayUse, USAGE_DAYS, UsageRpc } from '../shared/rpc/usage.ts'
import { lastDays } from '../shared/usage.ts'
import { makeSavedReset } from './savedReset.ts'
import { Threads } from './Threads.ts'

const decodeDays = Schema.decodeUnknownEffect(Schema.Array(DayUse))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(AccountUse))

export const usageHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const savedReset = yield* makeSavedReset
  const sums = sql.literal('sum(input) AS input, sum(cached) AS cached, sum(output) AS output, sum(cost) AS cost')
  return UsageRpc.of({
    ReadUsage: Effect.fnUntraced(function* () {
      const [first] = lastDays(new Date(yield* Clock.currentTimeMillis), USAGE_DAYS)
      const rows = yield* sql`SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, provider, projectId, ${sums}
        FROM token_usage WHERE at >= ${first?.getTime() ?? 0} GROUP BY day, provider, projectId`
      return yield* decodeDays(rows)
    }, Effect.orDie),
    ReadThreadUsage: ({ threadId }) =>
      sql`SELECT account, provider, ${sums} FROM token_usage WHERE threadId = ${threadId}
        GROUP BY account, provider ORDER BY min(at)`.pipe(Effect.flatMap(decodeAccounts), Effect.orDie),
    WatchContextParts: ({ threadId }) => threads.contextParts(threadId),
    ContinueAfterLimit: ({ threadId }) => threads.continueAfterLimit(threadId),
    ReadSavedResets: ({ accountId }) => savedReset.read(accountId),
    UseSavedReset: ({ threadId }) => savedReset.use(threadId),
  })
})
