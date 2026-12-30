import { Effect, Schema } from 'effect'
import type { UsageLimit } from '../../shared/domain.ts'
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
const RateLimits = Schema.Struct({
  /** Codex forbids to tell from the percentages that a limit is over. Null when it doesn't know. */
  ordinaryUsageAllowed: nullable(Schema.Boolean),
  rateLimits: Limits,
  /** The same one again, and those of single models. */
  rateLimitsByLimitId: nullable(Schema.Record(Schema.String, Limits)),
})

const HOUR = 60
const periodOf = (minutes: number | null | undefined) => {
  if (!minutes) return 'Limit'
  if (minutes === 7 * 24 * HOUR) return 'Week'
  const [count, unit] =
    minutes % (24 * HOUR) === 0 ? [minutes / 24 / HOUR, 'day'] : [Math.round(minutes / HOUR), 'hour']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

export const readUsage = Effect.fnUntraced(function* (server: AppServer) {
  const { ordinaryUsageAllowed, rateLimits, rateLimitsByLimitId } = yield* server.request(
    'account/rateLimits/read',
    undefined,
    RateLimits,
  )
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
  return { limits, allowed: ordinaryUsageAllowed === true }
})
