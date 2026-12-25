import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useId, useState } from 'react'
import {
  type Account,
  type AccountId,
  accountLabel,
  type ContextPart,
  type ContextUse,
  PROVIDER_NAMES,
  type Provider,
  type ThreadId,
  type TokenUse,
} from '../shared/domain.ts'
import { newTokens, tokens, worth } from './amounts.ts'
import { contextPartsAtom, threadUsageAtom, transcriptAtom } from './backend.ts'
import { estimateParts } from './contextParts.ts'
import { Icon } from './Icon.tsx'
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

const PartRow = (props: { readonly part: ContextPart; readonly used: number }) => {
  const { inside, name, tokens: size } = props.part
  const [open, setOpen] = useState(false)
  const label = (
    <>
      <span className="min-w-0 flex-1 truncate text-left">{name}</span>
      <span className="text-muted">{tokens(size)}</span>
      <span className="w-9 text-right">{Math.round((size / props.used) * 100)}%</span>
    </>
  )
  return (
    <li>
      {inside.length === 0 ? (
        <div className="flex items-center gap-2 pl-5.5">{label}</div>
      ) : (
        <button
          type="button"
          aria-expanded={open}
          className="flex w-full items-center gap-2 rounded hover:bg-line"
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" className={`text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
          {label}
        </button>
      )}
      <div aria-hidden className="mt-0.5 ml-5.5 h-1 overflow-hidden rounded-full bg-line">
        <div className="h-full rounded-full bg-accent" style={{ width: `${(size / props.used) * 100}%` }} />
      </div>
      {open && (
        <ul aria-label={name} className="py-1 pl-5.5 text-xs text-muted">
          {inside.map((one) => (
            <li key={one.name} className="flex gap-2">
              <span className="min-w-0 flex-1 truncate" title={one.name}>
                {one.name}
              </span>
              <span>{tokens(one.tokens)}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

const PartList = (props: { readonly parts: ReadonlyArray<ContextPart>; readonly used: number }) => (
  <ul aria-label="What takes the space" className="space-y-1.5">
    {props.parts.map((part) => (
      <PartRow key={part.name} part={part} used={props.used} />
    ))}
  </ul>
)
const ToldParts = (props: { readonly used: number; readonly threadId: ThreadId }) => {
  const result = useAtomValue(contextPartsAtom(props.threadId))
  if (AsyncResult.isFailure(result)) return <p className="text-bad">Could not be read.</p>
  if (!AsyncResult.isSuccess(result)) return null
  if (result.value === null) return <p className="text-muted">What takes the space shows after Claude’s next answer.</p>
  return <PartList parts={result.value} used={props.used} />
}
const EstimatedParts = (props: { readonly used: number; readonly threadId: ThreadId }) => {
  const transcript = useAtomValue(transcriptAtom(props.threadId))
  const items = AsyncResult.isSuccess(transcript) ? transcript.value.items : []
  return (
    <>
      <PartList parts={estimateParts(items, props.used)} used={props.used} />
      <p className="text-xs text-muted">Estimated from the chat: Codex only tells how much it is in all.</p>
    </>
  )
}

/** How full the agent's context is. Opens what takes the space, and what the thread has used in all. */
export const ContextBar = (props: {
  readonly context: ContextUse
  readonly threadId: ThreadId
  readonly provider: Provider
  readonly accounts: ReadonlyArray<Account>
}) => {
  const { size, used } = props.context
  const percent = (used / size) * 100
  const Parts = props.provider === 'claude' ? ToldParts : EstimatedParts
  const id = useId()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-label="Context and tokens"
        className="order-last ml-auto flex items-center gap-2 rounded py-1 tabular-nums hover:text-text"
        title={`${tokens(used)} of ${tokens(size)} tokens of context used. Click for what takes the space`}
      >
        <Meter label="Context used" percent={percent} className="w-8" />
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
        {/* Read again each time. */}
        {open && (
          <div className="w-80 space-y-3 px-2 py-1 tabular-nums">
            <section aria-label="Context" className="space-y-2">
              <h3 className="flex font-semibold">
                <span className="flex-1">Context</span>
                {tokens(used)} of {tokens(size)}
              </h3>
              {/* Only Claude tells. */}
              <Parts used={used} threadId={props.threadId} />
            </section>
            <section aria-label="In all" className="border-t border-line pt-2">
              <h3 className="font-semibold">Used in all</h3>
              <Totals threadId={props.threadId} accounts={props.accounts} />
            </section>
          </div>
        )}
      </div>
    </>
  )
}
