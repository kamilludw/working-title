import {
  type Obstacle,
  PROVIDER_NAMES,
  type Provider,
  type ThreadState,
  type TokenUse,
  type UsageLimit,
} from '../shared/domain.ts'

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
    hour: '2-digit',
    minute: '2-digit',
  })
}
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

/** What an agent that has a turn is up to. */
export const progressOf = (provider: Provider, state: ThreadState) => {
  const retry = state._tag === 'Running' ? state.retry : undefined
  switch (retry?._tag) {
    case 'Busy':
      return `${PROVIDER_NAMES[provider]} is busy, trying again (${retry.attempt} of ${retry.of})`
    case 'Offline':
      return provider === 'local'
        ? 'The local model doesn’t answer. Start Ollama or LM Studio again, or press Stop.'
        : 'No connection, trying again'
    case 'Limit':
      return `Limit reached, goes on at ${momentOf(retry.resetsAt)}`
    default:
      return 'Working…'
  }
}
export const limitName = ({ model, period }: Pick<UsageLimit, 'model' | 'period'>) =>
  model === null ? period : `${period} · ${model}`

export const BUSY = 'A temporary problem with the agent’s service, or the way to it.'
export const OFFLINE = 'The agent’s service can’t be reached. Check your connection.'
export const signedOutText = (provider: Provider) => `${PROVIDER_NAMES[provider]}’s sign-in no longer works.`
export const limitText = (
  { limit, resetsAt }: Pick<Extract<Obstacle, { _tag: 'Limit' }>, 'limit' | 'resetsAt'>,
  isOver: boolean,
) =>
  [
    `Plan limit reached${limit ? ` (${limitName(limit)})` : ''}.`,
    ...(resetsAt === null ? [] : [`${isOver ? 'It was reset at' : 'Resets'} ${momentOf(resetsAt)}.`]),
  ].join(' ')

/** The first round number that is no less. */
export const roundUp = (count: number) => {
  const unit = 10 ** Math.floor(Math.log10(Math.max(count, 1)))
  return ([1, 2, 5].find((times) => times * unit >= count) ?? 10) * unit
}
