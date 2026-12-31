import {
  type AccountStatus,
  type BackgroundTask,
  type Obstacle,
  PROVIDER_NAMES,
  type Provider,
  type ThreadState,
  type Timer,
  type UsageLimit,
} from './domain.ts'

const DAY = 24 * 3_600_000
/** A login of Claude can end this much before the date that it tells. */
const EARLIER = 3 * DAY

/** The time, with the day when that isn't obvious, and the date when the weekday could be another week's. */
export const momentOf = (at: number) => {
  const now = Date.now()
  const away = Math.abs(at - now)
  const wasEarlierDay = at < now && new Date(at).toDateString() !== new Date(now).toDateString()
  return new Date(at).toLocaleString('en-GB', {
    ...((away >= DAY || wasEarlierDay) && { weekday: 'short' }),
    ...(away >= 6 * DAY && { day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** The days only when the times alone would be a riddle. */
export const sleptText = ({ from, until }: { readonly from: number; readonly until: number }) => {
  const [start, end] = [from, until].map((at) =>
    new Date(at).toLocaleString('en-GB', {
      ...(until - from >= DAY && { weekday: 'short', day: 'numeric', month: 'short' }),
      hour: '2-digit',
      minute: '2-digit',
    }),
  )
  return `The Mac slept from ${start} to ${end}.`
}

/** For something that is to happen at `at`: that the login may have ended by then. */
export const signInEndText = (status: AccountStatus | null, at: number) =>
  status?._tag === 'SignedIn' && status.endsAt !== undefined && at > status.endsAt - EARLIER
    ? `Claude’s sign-in may end before that, by ${momentOf(status.endsAt)} at the latest.`
    : null

/** What an account has to end a limit with. */
export const savedText = ({ count, until }: { readonly count: number; readonly until: number | null }) => {
  const end = until === null ? '' : `, ${count === 1 ? '' : 'the first '}until ${momentOf(until)}`
  return `You have ${count} saved reset${count === 1 ? '' : 's'}${end}.`
}

/** For what an agent set itself. */
export const wakesText = ({ at }: Timer) => (at === null ? 'Wakes itself later' : `Wakes itself at ${momentOf(at)}`)

/** For what an agent left running. */
export const runsText = (tasks: ReadonlyArray<BackgroundTask>) =>
  `Still running: ${tasks.map(({ name }) => name.split('\n', 1)[0]).join(', ')}`

/** What an agent that has a turn is up to. */
export const progressOf = (provider: Provider, state: ThreadState) => {
  const retry = state._tag === 'Running' ? state.retry : undefined
  switch (retry?._tag) {
    case 'Busy':
      return `${PROVIDER_NAMES[provider]} is busy, trying again (${retry.attempt} of ${retry.of})`
    case 'Offline':
      return provider === 'local'
        ? 'The local model doesn’t answer. Start Ollama, LM Studio or Splash again, or press Stop.'
        : 'No connection, trying again'
    case 'Limit':
      return `Limit reached, goes on at ${momentOf(retry.resetsAt)}`
    case 'Shortening':
      return 'Shortening the chat…'
    case 'Resting':
      return `Resting until ${momentOf(retry.until)}`
    default:
      return 'Working…'
  }
}
export const limitName = ({ model, period }: Pick<UsageLimit, 'model' | 'period'>) =>
  model === null ? period : `${period} · ${model}`

/** As in “91% of the week is used”. */
export const usedText = ({ model, percent, period }: UsageLimit) =>
  `${Math.round(percent)}% of the ${period === 'Week' ? 'week' : 'plan'}${model === null ? '' : ` for ${model}`}`

export const BUSY = 'A temporary problem with the agent’s service, or the way to it.'
export const OFFLINE = 'The agent’s service can’t be reached. Check your connection.'
export const signedOutText = (provider: Provider) => `${PROVIDER_NAMES[provider]}’s sign-in no longer works.`
export const limitText = (
  { limit, resetsAt }: Pick<Extract<Obstacle, { _tag: 'Limit' }>, 'limit' | 'resetsAt'>,
  isOver: boolean,
  /** Set when the chat goes on by itself then. */
  goesOnAt?: number,
) =>
  [
    `Plan limit reached${limit ? ` (${limitName(limit)})` : ''}.`,
    ...(goesOnAt !== undefined
      ? [`Goes on by itself at ${momentOf(goesOnAt)}.`]
      : resetsAt === null
        ? []
        : [`${isOver ? 'It was reset at' : 'Resets'} ${momentOf(resetsAt)}.`]),
  ].join(' ')
