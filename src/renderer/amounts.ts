import type { TokenUse, UsageLimit } from '../shared/domain.ts'

const DAY = 24 * 3_600_000
const compact = new Intl.NumberFormat(undefined, { notation: 'compact' })
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export const tokens = (count: number) => compact.format(count)
/** Without what came from the cache: that is most of it, and costs next to nothing. */
export const newTokens = ({ input, output }: TokenUse) => input + output
export const worth = (cost: number) => (cost < 0.01 ? 'less than $0.01' : `about ${dollars.format(cost)}`)

/** The time, with the day when that isn't obvious. */
export const momentOf = (at: number) => {
  const isNear = Math.abs(at - Date.now()) < DAY
  return new Date(at).toLocaleString(undefined, {
    ...(!isNear && { weekday: 'short' }),
    hour: 'numeric',
    minute: '2-digit',
  })
}
export const limitName = ({ model, period }: Pick<UsageLimit, 'model' | 'period'>) =>
  model === null ? period : `${period} · ${model}`

/** The first round number that is no less. */
export const roundUp = (count: number) => {
  const unit = 10 ** Math.floor(Math.log10(Math.max(count, 1)))
  return ([1, 2, 5].find((times) => times * unit >= count) ?? 10) * unit
}
