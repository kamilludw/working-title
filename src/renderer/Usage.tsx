import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef } from 'react'
import { type Account, accountLabel, type Thread, type UsageLimit } from '../shared/domain.ts'
import { isOver, limitNear } from '../shared/limits.ts'
import { limitName, momentOf } from '../shared/obstacleText.ts'
import { catalogsAtom, usageAtom } from './backend.ts'
import { Meter } from './Meter.tsx'
import { nowAtom } from './now.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { resolve } from './settings.ts'

const MINUTE = 60_000
const thenResets = (resetsAt: number | null) => (resetsAt === null ? '' : `, resets ${momentOf(resetsAt)}`)
const describe = (limit: UsageLimit) =>
  `${limitName(limit)}: ${Math.round(limit.percent)}% used${thenResets(limit.resetsAt)}`

const useUsage = (account: Account) => {
  const result = useAtomValue(usageAtom(account.id))
  // The last answer stays while the next one is on its way, but not when that one fails: it may be of another login.
  return { result, usage: AsyncResult.isSuccess(result) ? result.value : null }
}

/**
 * Shows nothing. Asks again after each of the account's turns, wherever the user is by then. `working` is how many
 * threads have one, and `limitedUntil` when the last limit that stops one resets, if any.
 */
export const UsageRefresh = (props: {
  readonly account: Account
  readonly working: number
  readonly limitedUntil: number
}) => {
  const { account, limitedUntil, working } = props
  const refresh = useAtomRefresh(usageAtom(account.id))
  const asked = useRef(Date.now())
  const worked = useRef(0)
  useEffect(() => {
    const ask = () => {
      asked.current = Date.now()
      refresh()
    }
    if (working < worked.current) ask()
    worked.current = working
    // The account may be in use elsewhere too. Not at every focus, as it can take a new process each time, unless a
    // chat waits for a limit: that may be over early.
    const onFocus = () => (limitedUntil > Date.now() || Date.now() - asked.current > 5 * MINUTE) && ask()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [limitedUntil, working, refresh])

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
  const now = useAtomValue(nowAtom)

  // A model's own limit only matters to who uses that model.
  if (!usage?.some(({ model }) => model === null)) return null
  const limits = usage.filter((limit) => !isOver(limit, now))
  const [first] = limits.filter(({ model }) => model === null).toSorted((a, b) => b.percent - a.percent)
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
        <Meter label={first?.period ?? ''} percent={first?.percent ?? null} className="w-0 min-w-0 flex-1" />
        <span className="w-8 text-right tabular-nums">{first ? `${Math.round(first.percent)}%` : '–'}</span>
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

/** Warns when little is left for the account and model of a thread. */
export const NearLimit = ({ thread }: { readonly thread: Thread }) => {
  const usage = useAtomValue(usageAtom(thread.account))
  const catalog = useAtomValue(catalogsAtom(thread.projectId)).get(thread.account)
  const now = useAtomValue(nowAtom)
  if (!AsyncResult.isSuccess(usage)) return null
  const model =
    catalog && AsyncResult.isSuccess(catalog)
      ? resolve(catalog.value, thread.settings, thread.provider).model
      : undefined
  const near = limitNear(usage.value, model?.name ?? null, now)
  if (!near) return null
  const left = Math.max(0, Math.round(100 - near.percent))
  return (
    <p className="mx-auto w-full max-w-3xl px-5 pb-2 text-xs text-warn">
      Plan limit ({limitName(near)}): {left === 0 ? 'nothing' : `${left}%`} left{thenResets(near.resetsAt)}
    </p>
  )
}

/** Every limit of a signed-in account. */
export const UsageDetails = ({ account }: { readonly account: Account }) => {
  const { result, usage } = useUsage(account)
  const refresh = useAtomRefresh(usageAtom(account.id))
  const now = useAtomValue(nowAtom)
  const failed = AsyncResult.isFailure(result) && !result.waiting
  // A failure may be from before the sign-in.
  // Only once, or a failure that stays would ask for ever.
  useEffect(() => {
    if (failed) refresh()
  }, [])
  if (!usage) return failed ? <p className="text-muted">Usage is not available right now.</p> : null
  return (
    <ul aria-label={`Usage of ${account.name}`} className="space-y-1 text-muted">
      {usage.map((limit) => {
        const over = isOver(limit, now)
        return (
          <li key={`${limit.period} ${limit.model}`} className="flex flex-wrap items-center gap-x-4">
            <span className="flex min-w-0 grow basis-56 items-center gap-4">
              <span className="w-28 truncate">{limitName(limit)}</span>
              <Meter label={describe(limit)} percent={over ? null : limit.percent} className="min-w-10 flex-1" />
              <span className="w-10 shrink-0 text-right tabular-nums">{!over && `${Math.round(limit.percent)}%`}</span>
            </span>
            <span className="ml-auto w-44 whitespace-nowrap text-right">
              {limit.resetsAt !== null && `${over ? 'reset' : 'resets'} ${momentOf(limit.resetsAt)}`}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
