import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useId, useState } from 'react'
import {
  type Account,
  type AccountId,
  accountLabel,
  type ContextUse,
  PROVIDER_NAMES,
  type Provider,
  type ThreadId,
  type TokenUse,
} from '../shared/domain.ts'
import { newTokens, tokens, worth } from './amounts.ts'
import { threadUsageAtom } from './backend.ts'
import { Meter } from './Meter.tsx'

const Totals = (props: { readonly threadId: ThreadId; readonly accounts: ReadonlyArray<Account> }) => {
  const { accounts } = props
  const result = useAtomValue(threadUsageAtom(props.threadId))
  if (AsyncResult.isFailure(result)) return <p className="text-bad">Could not be read.</p>
  if (!AsyncResult.isSuccess(result)) return null
  if (result.value.length === 0) return <p className="text-muted">Nothing counted yet.</p>
  const nameOf = (use: { readonly account: AccountId; readonly provider: Provider }) => {
    const account = accounts.find(({ id }) => id === use.account)
    return account ? accountLabel(account, accounts) : PROVIDER_NAMES[use.provider]
  }
  return result.value.map((use) => (
    <section key={use.account} aria-label={nameOf(use)}>
      {result.value.length > 1 && <h3 className="text-muted">{nameOf(use)}</h3>}
      <Use use={use} />
    </section>
  ))
}
const Use = ({ use }: { readonly use: TokenUse }) => (
  <>
    <p>{tokens(newTokens(use))} tokens</p>
    <p className="text-muted">and {tokens(use.cached)} from cache</p>
    {use.cost !== null && <p>Worth {worth(use.cost)} at API prices</p>}
  </>
)

/** How full the agent's context is. Opens what the thread has used in all. */
export const ContextBar = (props: {
  readonly context: ContextUse
  readonly threadId: ThreadId
  readonly accounts: ReadonlyArray<Account>
}) => {
  const { size, used } = props.context
  const percent = (used / size) * 100
  const id = useId()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-label="Context and tokens"
        className="order-last ml-auto flex items-center gap-2 rounded py-1 tabular-nums hover:text-text"
        title={`${tokens(used)} of ${tokens(size)} tokens of context used`}
      >
        <Meter label="Context used" percent={percent} className="w-20" />
        {Math.round(percent)}%
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
        aria-label="Used in this chat"
        className="menu dropdown-end"
        onToggle={({ newState }) => setOpen(newState === 'open')}
      >
        <div className="space-y-2 px-2 py-1 whitespace-nowrap tabular-nums">
          <p>
            Context: {tokens(used)} of {tokens(size)}
          </p>
          {/* Read again each time. */}
          {open && <Totals threadId={props.threadId} accounts={props.accounts} />}
        </div>
      </div>
    </>
  )
}
