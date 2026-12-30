import type { Options, Query } from '@anthropic-ai/claude-agent-sdk/core'
import { Schema } from 'effect'
import type { PlanUse, UsageLimit } from '../../shared/domain.ts'
import { askClaude } from './ask.ts'
import type { Launcher } from './process.ts'

const nullable = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const Limit = Schema.Struct({ utilization: nullable(Schema.Number), resets_at: nullable(Schema.String) })
const Usage = Schema.Struct({
  rate_limits_available: Schema.optionalKey(Schema.Boolean),
  rate_limits: nullable(
    Schema.Struct({
      five_hour: nullable(Limit),
      seven_day: nullable(Limit),
      model_scoped: nullable(Schema.Array(Schema.Struct({ ...Limit.fields, display_name: Schema.String }))),
    }),
  ),
})
const decodeUsage = Schema.decodeUnknownPromise(Usage)

const toLimit = (period: string, model: string | null, limit: typeof Limit.Type | null | undefined) =>
  limit && typeof limit.utilization === 'number'
    ? [
        {
          period,
          model,
          percent: limit.utilization,
          resetsAt: limit.resets_at ? Date.parse(limit.resets_at) || null : null,
        } satisfies UsageLimit,
      ]
    : []

export const usageOf = async (claude: Query): Promise<PlanUse> => {
  // The SDK may rename this at any time, which then shows as an error under Settings.
  const answer = await claude.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
  const { rate_limits: limits, rate_limits_available: hasPlan } = await decodeUsage(answer)
  if (!limits) {
    if (hasPlan) throw new Error('Its server gave no answer.')
    return { limits: [], allowed: true }
  }
  const all = [
    ...toLimit('5 hours', null, limits.five_hour),
    ...toLimit('Week', null, limits.seven_day),
    ...(limits.model_scoped ?? []).flatMap((limit) => toLimit('Week', limit.display_name, limit)),
  ]
  return { limits: all, allowed: true }
}

export const readUsage = (options: Options, launcher: Launcher) =>
  askClaude(options, launcher, 'tell its usage', usageOf)
