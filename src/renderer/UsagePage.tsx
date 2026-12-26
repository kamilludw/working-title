import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useEffect } from 'react'
import { PROVIDER_NAMES, type Provider, type TokenUse } from '../shared/domain.ts'
import { type DayUse, USAGE_DAYS } from '../shared/rpc/usage.ts'
import { dayOf, lastDays, totalOf } from '../shared/usage.ts'
import { About } from './About.tsx'
import { newTokens, roundUp, tokens, worth } from './amounts.ts'
import { dailyUsageAtom, workspaceAtom } from './backend.ts'

/** From the bottom of a bar to its top. */
const PROVIDERS: ReadonlyArray<Provider> = ['codex', 'claude', 'local']
const COLOURS: Record<Provider, string> = { codex: 'bg-codex', claude: 'bg-claude', local: 'bg-local' }

/** A formatter that is kept would keep its time zone too. */
const dayName = (day: Date) => day.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

const Swatch = ({ provider }: { readonly provider: Provider }) => (
  <span aria-hidden className={`inline-block size-2 shrink-0 rounded-sm ${COLOURS[provider]}`} />
)

const Bar = (props: {
  readonly day: Date
  readonly uses: ReadonlyArray<DayUse>
  readonly top: number
  /** Where there is room for what it says. */
  readonly side: 'left' | 'right'
}) => {
  const total = newTokens(totalOf(props.uses))
  const parts = PROVIDERS.flatMap((provider) => {
    const used = newTokens(totalOf(props.uses.filter((use) => use.provider === provider)))
    return used > 0 ? [{ provider, used }] : []
  })
  return (
    <li className="group relative flex h-full min-w-0 flex-1 flex-col-reverse gap-px px-px hover:bg-line/50">
      {parts.map(({ provider, used }) => (
        <span
          key={provider}
          aria-hidden
          className={`mx-auto min-h-px w-full max-w-5 nth-last-2:rounded-t-[3px] ${COLOURS[provider]}`}
          style={{ height: `${(used / props.top) * 100}%` }}
        />
      ))}
      <div
        className={`pointer-events-none absolute top-0 z-10 rounded-lg border border-line bg-panel px-2 py-1 text-xs whitespace-nowrap tabular-nums opacity-0 shadow-lg group-hover:opacity-100 ${props.side === 'left' ? 'right-full mr-1' : 'left-full ml-1'}`}
      >
        <p className="font-semibold">
          {dayName(props.day)}: {tokens(total)}
        </p>
        {parts.map(({ provider, used }) => (
          <p key={provider} className="flex items-center gap-1.5">
            <Swatch provider={provider} />
            {PROVIDER_NAMES[provider]} {tokens(used)}
          </p>
        ))}
      </div>
    </li>
  )
}

const Chart = ({ days, uses }: { readonly days: ReadonlyArray<Date>; readonly uses: ReadonlyArray<DayUse> }) => {
  const byDay = Map.groupBy(uses, ({ day }) => day)
  const bars = days.map((day) => ({ day, uses: byDay.get(dayOf(day)) ?? [] }))
  const top = roundUp(Math.max(...bars.map((bar) => newTokens(totalOf(bar.uses)))))
  return (
    <figure className="grid grid-cols-[1fr_auto] gap-x-2 text-xs text-muted">
      <ul
        aria-label="Tokens per day"
        className="flex h-40 border-t border-b border-line bg-[linear-gradient(var(--line),var(--line))] bg-size-[100%_1px] bg-center bg-no-repeat text-text"
      >
        {bars.map((bar, at) => (
          <Bar key={bar.day.getTime()} {...bar} top={top} side={at < days.length / 2 ? 'right' : 'left'} />
        ))}
      </ul>
      <div aria-hidden className="flex flex-col justify-between leading-none tabular-nums">
        <span>{tokens(top)}</span>
        <span>{tokens(top / 2)}</span>
        <span>0</span>
      </div>
      <div aria-hidden className="flex justify-between pt-1">
        {[days[0], days[Math.floor(days.length / 2)]].map(
          (day) => day && <span key={day.getTime()}>{dayName(day)}</span>,
        )}
        <span>Today</span>
      </div>
    </figure>
  )
}

const Table = (props: {
  readonly of: string
  readonly rows: ReadonlyArray<{ readonly key: string; readonly name: ReactNode; readonly use: TokenUse }>
}) => (
  // Where that is too narrow, the numbers are below the name.
  <table className="w-full table-fixed tabular-nums @max-[520px]:[&_th]:w-auto @max-[520px]:[&_th:first-child]:col-span-3 @max-[520px]:[&_tr]:grid @max-[520px]:[&_tr]:grid-cols-3">
    <thead className="text-xs text-muted">
      <tr className="[&>th]:py-1 [&>th]:font-normal">
        <th scope="col" className="text-left">
          {props.of}
        </th>
        <th scope="col" className="w-24 text-right">
          Tokens
        </th>
        <th scope="col" className="w-28 text-right">
          From cache
        </th>
        <th scope="col" className="w-40 text-right">
          Worth at API prices
        </th>
      </tr>
    </thead>
    <tbody>
      {props.rows.map(({ key, name, use }) => (
        <tr key={key} className="border-t border-line [&>*]:py-1">
          <th scope="row" className="truncate text-left font-normal">
            {name}
          </th>
          <td className="text-right">{tokens(newTokens(use))}</td>
          <td className="text-right text-muted">{tokens(use.cached)}</td>
          <td className="text-right">
            {use.cost === null ? <span className="text-muted">not told</span> : worth(use.cost)}
          </td>
        </tr>
      ))}
    </tbody>
  </table>
)

/** What the agents used lately, in this app. */
export const UsagePage = () => {
  const result = useAtomValue(dailyUsageAtom)
  const refresh = useAtomRefresh(dailyUsageAtom)
  const workspace = useAtomValue(workspaceAtom)
  useEffect(() => {
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  if (AsyncResult.isFailure(result)) return <p className="text-bad">Could not be read.</p>
  if (!AsyncResult.isSuccess(result)) return null
  const uses = result.value
  if (uses.length === 0) return <p className="text-muted">Nothing used in the last {USAGE_DAYS} days.</p>

  const projects = AsyncResult.isSuccess(workspace) ? workspace.value.projects : []
  const byProject = Map.groupBy(uses, ({ projectId }) => projects.find(({ id }) => id === projectId))
  return (
    <div className="space-y-6">
      <div>
        <h2>Last {USAGE_DAYS} days, in this app</h2>
        <About>
          How many tokens your chats here used. What you do in a terminal or in the agents’ own apps isn’t in it, nor
          are the names of chats, drafts and ⌘I. How much of your plan is left is with the accounts, under Providers.
        </About>
      </div>
      <Chart days={lastDays(new Date(), USAGE_DAYS)} uses={uses} />
      <Table
        of="Agent"
        rows={PROVIDERS.flatMap((provider) => {
          const own = uses.filter((use) => use.provider === provider)
          const name = (
            <span className="flex items-center gap-2">
              <Swatch provider={provider} />
              {PROVIDER_NAMES[provider]}
            </span>
          )
          return own.length > 0 ? [{ key: provider, name, use: totalOf(own) }] : []
        })}
      />
      <Table
        of="Project"
        rows={[...byProject]
          .map(([project, own]) => ({
            key: project?.id ?? 'deleted',
            name: project ? <span title={project.name}>{project.name}</span> : 'Deleted projects',
            use: totalOf(own),
          }))
          .toSorted((a, b) => newTokens(b.use) - newTokens(a.use))}
      />
      <p className="text-xs text-muted">
        Only Claude tells what its tokens are worth. With a plan you don’t pay per token.
      </p>
    </div>
  )
}
