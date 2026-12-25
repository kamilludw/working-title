import type { TokenUse } from '../shared/domain.ts'

const compact = new Intl.NumberFormat(undefined, { notation: 'compact' })
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export const tokens = (count: number) => compact.format(count)
/** Without what came from the cache: that is most of it, and costs next to nothing. */
export const newTokens = ({ input, output }: TokenUse) => input + output
export const worth = (cost: number) => (cost < 0.01 ? 'less than $0.01' : `about ${dollars.format(cost)}`)

/** The day and the time, for what may be weeks away. A formatter that is kept would keep its time zone too. */
export const dayMomentOf = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
/** What a date field takes: local time, without a zone. */
export const localTime = (at: number) =>
  new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

/** The first round number that is no less. */
export const roundUp = (count: number) => {
  const unit = 10 ** Math.floor(Math.log10(Math.max(count, 1)))
  return ([1, 2, 5].find((times) => times * unit >= count) ?? 10) * unit
}
