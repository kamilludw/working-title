import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import {
  type Account,
  accountLabel,
  type Model,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
  UNSET,
} from '../shared/domain.ts'
import { catalogsAtom, modelsAtom } from './backend.ts'
import { Icon } from './Icon.tsx'
import { ModelMenu } from './ModelMenu.tsx'
import { Segments, Switch } from './Switch.tsx'
import { resolve, withModel } from './settings.ts'

/** Which account and model answer the next message, and how. */
export const AgentPicker = ({
  thread,
  accounts,
  disabled,
  onChange,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly disabled: boolean
  readonly onChange: (account: Account, settings: Settings) => void
}) => {
  const { projectId, provider, settings } = thread
  const account = accounts.find(({ id }) => id === thread.account)
  const results = useAtomValue(catalogsAtom(projectId))
  const result = results.get(thread.account)
  const now = result && AsyncResult.isSuccess(result) ? resolve(result.value, settings) : null
  const shown = now?.shown ?? settings
  const id = shown.model
  // From the first change on, everything shown is what is asked for.
  const set = (patch: Partial<Settings>) => account && onChange(account, { ...shown, ...patch })

  // The user may have gone to sign in or install the agent.
  const registry = useContext(RegistryContext)
  const retry = () => {
    for (const [accountId, result] of results)
      if (AsyncResult.isFailure(result) && !result.waiting) registry.refresh(modelsAtom({ projectId, accountId }))
  }
  useEffect(() => {
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  })
  // Coming back from Settings can be so quick that the old answer is still there.
  useEffect(retry, [])

  const listOf = (id: Account['id']) => {
    const result = results.get(id)
    if (!result) return { models: [], note: null }
    if (AsyncResult.isSuccess(result)) return { models: result.value.models, note: null }
    const [error] = AsyncResult.isFailure(result) ? Cause.prettyErrors(result.cause) : []
    return { models: [], note: AsyncResult.isInitial(result) ? 'Loading…' : (error?.message ?? 'Not available') }
  }
  const pick = (next: Account, model: Model) => {
    const catalog = results.get(next.id)
    if (!catalog || !AsyncResult.isSuccess(catalog)) return
    onChange(next, withModel(next.id === thread.account ? shown : resolve(catalog.value, UNSET).shown, model))
  }

  const { efforts = [], speeds = [], ultracode = false } = now?.model ?? {}
  const [normal, fast] = speeds
  const model = now?.model?.name ?? id ?? `${PROVIDER_NAMES[provider]} default`
  const hasTwo = accounts.filter((other) => other.provider === provider).length > 1
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-4 px-5 pb-3 text-xs text-muted">
      <ModelMenu
        provider={provider}
        account={thread.account}
        current={id}
        label={account ? (hasTwo ? `${model} · ${account.name}` : model) : 'Account removed'}
        disabled={disabled}
        lists={accounts
          .toSorted((a, b) => a.provider.localeCompare(b.provider))
          .map((other) => ({ account: other, name: accountLabel(other, accounts), ...listOf(other.id) }))}
        onPick={pick}
      />
      {efforts.length > 0 && (
        <span className="relative flex items-center has-enabled:hover:text-text">
          <select
            aria-label="Effort"
            value={shown.effort ?? ''}
            disabled={disabled}
            className="appearance-none rounded bg-transparent py-1 pr-5"
            onChange={(event) => set({ effort: event.target.value || null })}
          >
            {!efforts.includes(shown.effort ?? '') && (
              <option value={shown.effort ?? ''}>{shown.effort ?? 'Default effort'}</option>
            )}
            {efforts.map((effort) => (
              <option key={effort}>{effort}</option>
            ))}
          </select>
          <Icon name="chevron" className="pointer-events-none absolute right-0 rotate-90" />
        </span>
      )}
      {normal && fast && speeds.length === 2 && (
        <Switch
          label={fast.name}
          title="Faster answers. Uses more of your plan."
          checked={shown.speed === fast.id}
          disabled={disabled}
          onChange={(on) => set({ speed: on ? fast.id : normal.id })}
        />
      )}
      {speeds.length > 2 && (
        <Segments
          label="Speed"
          options={speeds}
          value={shown.speed}
          disabled={disabled}
          onChange={(speed) => set({ speed })}
        />
      )}
      {ultracode && (
        <Switch
          label="Ultracode"
          title="Claude plans the work and runs many subagents. Uses far more of your plan."
          checked={shown.ultracode ?? false}
          disabled={disabled}
          onChange={(on) => set({ ultracode: on })}
        />
      )}
    </div>
  )
}
