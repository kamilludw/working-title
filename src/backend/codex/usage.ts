import { Effect, Schema } from 'effect'
import type { PlanUse, UsageLimit } from '../../shared/domain.ts'
import { type ResetAttempt, ResetOutcome } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'

const nullable = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const Window = Schema.Struct({
  usedPercent: Schema.Number,
  windowDurationMins: nullable(Schema.Number),
  resetsAt: nullable(Schema.Number),
})
const Limits = Schema.Struct({
  limitName: nullable(Schema.String),
  primary: nullable(Window),
  secondary: nullable(Window),
})
const Credit = Schema.Struct({
  id: Schema.String,
  resetType: Schema.String,
  status: Schema.String,
  /** In seconds. */
  expiresAt: nullable(Schema.Number),
})
const RateLimits = Schema.Struct({
  /** Codex forbids to tell from the percentages that a limit is over. Null when it doesn't know. */
  ordinaryUsageAllowed: nullable(Schema.Boolean),
  rateLimits: Limits,
  /** The same one again, and those of single models. */
  rateLimitsByLimitId: nullable(Schema.Record(Schema.String, Limits)),
  /** Resets to use when the user likes. Without `credits` only their number is known, and there may be more than those. */
  rateLimitResetCredits: nullable(
    Schema.Struct({ availableCount: Schema.Number, credits: nullable(Schema.Array(Credit)) }),
  ),
})

const HOUR = 60
const periodOf = (minutes: number | null | undefined) => {
  if (!minutes) return 'Limit'
  if (minutes === 7 * 24 * HOUR) return 'Week'
  const [count, unit] =
    minutes % (24 * HOUR) === 0 ? [minutes / 24 / HOUR, 'day'] : [Math.round(minutes / HOUR), 'hour']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

const savedIn = ({ rateLimitResetCredits: saved }: typeof RateLimits.Type): Pick<PlanUse, 'resets'> => {
  if (!saved || saved.availableCount < 1) return {}
  const [first] = (saved.credits ?? [])
    .filter(({ resetType, status }) => resetType === 'codexRateLimits' && status === 'available')
    .map(({ expiresAt, id }) => ({ id, until: expiresAt ? expiresAt * 1000 : null }))
    .toSorted((a, b) => (a.until ?? Number.MAX_VALUE) - (b.until ?? Number.MAX_VALUE))
  return { resets: { count: saved.availableCount, first: first ?? null } }
}

export const useReset = (server: AppServer, { creditId, key }: ResetAttempt) =>
  server
    .request(
      'account/rateLimitResetCredit/consume',
      { idempotencyKey: key, ...(creditId !== null && { creditId }) },
      Schema.Struct({ outcome: ResetOutcome }),
    )
    .pipe(Effect.map(({ outcome }) => outcome))

export const readUsage = Effect.fnUntraced(function* (server: AppServer) {
  const answer = yield* server.request('account/rateLimits/read', undefined, RateLimits)
  const { ordinaryUsageAllowed, rateLimits, rateLimitsByLimitId } = answer
  const others = Object.values(rateLimitsByLimitId ?? {}).filter(({ limitName }) => limitName)
  const limits = [{ ...rateLimits, limitName: null }, ...others].flatMap(({ limitName, primary, secondary }) =>
    [primary, secondary].flatMap(
      (window): ReadonlyArray<UsageLimit> =>
        window
          ? [
              {
                period: periodOf(window.windowDurationMins),
                model: limitName ?? null,
                percent: window.usedPercent,
                resetsAt: window.resetsAt ? window.resetsAt * 1000 : null,
              },
            ]
          : [],
    ),
  )
  return { limits, allowed: ordinaryUsageAllowed === true, ...savedIn(answer) }
})
