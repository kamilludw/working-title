import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef } from 'react'
import { type Account, accountLabel, type UsageLimit } from '../shared/domain.ts'
import { usageAtom } from './backend.ts'
import { Meter } from './Meter.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

const MINUTE = 60_000
const resets = (at: number) => {
  const day = at - Date.now() < 24 * 60 * MINUTE ? {} : ({ weekday: 'short' } as const)
  return new Date(at).toLocaleString(undefined, { ...day, hour: 'numeric', minute: '2-digit' })
}
const describe = ({ model, percent, period, resetsAt }: UsageLimit) =>
  `${period}${model === null ? '' : ` · ${model}`}: ${Math.round(percent)}% used${
    resetsAt === null ? '' : `, resets ${resets(resetsAt)}`
  }`

const useUsage = (account: Account) => {
  const result = useAtomValue(usageAtom(account.id))
  // The last answer stays while the next one is on its way, but not when that one fails: it may be of another login.
  return { result, usage: AsyncResult.isSuccess(result) ? result.value : null }
}

/** Shows nothing. Asks again after the account's turns, wherever the user is by then. */
export const UsageRefresh = (props: { readonly account: Account; readonly working: boolean }) => {
  const { account, working } = props
  const refresh = useAtomRefresh(usageAtom(account.id))
  const asked = useRef(Date.now())
  const worked = useRef(false)
  useEffect(() => {
    const ask = () => {
      asked.current = Date.now()
      refresh()
    }
    if (worked.current && !working) ask()
    worked.current = working
    // The account may be in use elsewhere too. Not at every focus: it can take a new process each time.
    const onFocus = () => Date.now() - asked.current > 5 * MINUTE && ask()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [working, refresh])

  return null
}

/** The limit an account will hit first, in one line. Nothing for one without limits, or not signed in. */
const UsageRow = (props: {
  readonly account: Account
  readonly label: string
  readonly hasTwo: boolean
  readonly onOpen: () => void
}) => {
  const { account, label } = props
  const { usage } = useUsage(account)

  const limits = usage ?? []
  // A model's own limit only matters to who uses that model.
  const [first] = limits.filter(({ model }) => model === null).toSorted((a, b) => b.percent - a.percent)
  if (!first) return null
  return (
    <li>
      <button
        type="button"
        aria-label={`Usage of ${label}`}
        title={[label, ...limits.map(describe)].join('\n')}
        className="flex w-full items-center gap-2 rounded px-2 py-1 text-xs text-muted hover:bg-line/60 hover:text-text"
        onClick={props.onOpen}
      >
        <ProviderIcon provider={account.provider} />
        {props.hasTwo && <span className="w-16 truncate text-left">{account.name}</span>}
        <Meter label={first.period} percent={first.percent} className="w-0 min-w-0 flex-1" />
        <span className="w-8 text-right tabular-nums">{Math.round(first.percent)}%</span>
      </button>
    </li>
  )
}

export const UsageList = (props: {
  readonly accounts: ReadonlyArray<Account>
  readonly onOpen: (account: Account) => void
}) => (
  <ul aria-label="Usage" className="px-2 pt-2 empty:hidden">
    {props.accounts
      .toSorted((a, b) => a.provider.localeCompare(b.provider))
      .map((account) => (
        <UsageRow
          key={account.id}
          account={account}
          label={accountLabel(account, props.accounts)}
          hasTwo={props.accounts.filter(({ provider }) => provider === account.provider).length > 1}
          onOpen={() => props.onOpen(account)}
        />
      ))}
  </ul>
)

/** Every limit of a signed-in account. */
export const UsageDetails = ({ account }: { readonly account: Account }) => {
  const { result, usage } = useUsage(account)
  const refresh = useAtomRefresh(usageAtom(account.id))
  const failed = AsyncResult.isFailure(result) && !result.waiting
  // A failure may be from before the sign-in.
  // Only once, or a failure that stays would ask for ever.
  useEffect(() => {
    if (failed) refresh()
  }, [])
  if (!usage) return failed ? <p className="text-muted">Usage is not available right now.</p> : null
  return (
    <ul aria-label={`Usage of ${account.name}`} className="space-y-1 text-muted">
      {usage.map((limit) => (
        <li key={`${limit.period} ${limit.model}`} className="flex items-center gap-4">
          <span className="w-28 shrink-0 truncate">
            {limit.period}
            {limit.model !== null && ` · ${limit.model}`}
          </span>
          <Meter label={describe(limit)} percent={limit.percent} className="min-w-0 flex-1" />
          <span className="w-10 text-right tabular-nums">{Math.round(limit.percent)}%</span>
          <span className="w-32 text-right">{limit.resetsAt !== null && `resets ${resets(limit.resetsAt)}`}</span>
        </li>
      ))}
    </ul>
  )
}
