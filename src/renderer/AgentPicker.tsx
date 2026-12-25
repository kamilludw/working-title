import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import {
  type Account,
  type Catalog,
  type Model,
  type Permission,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
  UNSET,
} from '../shared/domain.ts'
import { catalogsAtom, modelsAtom } from './backend.ts'
import { ContextBar } from './ContextBar.tsx'
import { Icon } from './Icon.tsx'
import { ModelMenu } from './ModelMenu.tsx'
import { modelLists } from './modelLists.ts'
import { Segments, Switch } from './Switch.tsx'
import { resolve, withModel } from './settings.ts'

const PERMISSIONS: Record<Permission, { readonly name: string; readonly title: string }> = {
  ask: { name: 'Ask first', title: 'Asks before it changes anything.' },
  edit: { name: 'Edit files', title: 'Edits files in the project by itself. Asks before it goes further.' },
  full: { name: 'Full access', title: 'Never asks. It can do anything you can do on this computer.' },
}

export const PermissionSelect = ({
  permission,
  disabled,
  onChange,
}: {
  readonly permission: Permission
  readonly disabled: boolean
  readonly onChange: (permission: Permission) => void
}) => (
  <span
    className={`relative flex items-center has-enabled:hover:text-text ${permission === 'full' ? 'text-warn' : ''}`}
    title={PERMISSIONS[permission].title}
  >
    <select
      aria-label="Permissions"
      value={permission}
      disabled={disabled}
      className="field-sizing-content appearance-none rounded bg-transparent py-1 pr-5"
      onChange={(event) => onChange(event.target.value as Permission)}
    >
      {Object.entries(PERMISSIONS).map(([id, { name, title }]) => (
        <option key={id} value={id} title={title}>
          {name}
        </option>
      ))}
    </select>
    <Icon name="chevron" className="pointer-events-none absolute right-0 rotate-90" />
  </span>
)

const NOT_OFFERED = '(not offered)'

const isEmpty = (result: AsyncResult.AsyncResult<Catalog, unknown>) =>
  AsyncResult.isSuccess(result) && result.value.models.length === 0

/** Which account and model answer the next message, how, and with how much room left. */
export const AgentPicker = ({
  thread,
  accounts,
  disabled,
  onChange,
  onPermission,
  onPlanning,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly disabled: boolean
  readonly onChange: (account: Account, settings: Settings) => void
  readonly onPermission: (permission: Permission) => void
  readonly onPlanning: (planning: boolean) => void
}) => {
  const { permission, planning, projectId, provider, settings } = thread
  // After a switch the next message starts a new conversation.
  const context = thread.providerThreadOf === thread.account ? thread.context : null
  const account = accounts.find(({ id }) => id === thread.account)
  const results = useAtomValue(catalogsAtom(projectId))
  const result = results.get(thread.account)
  const now = result && AsyncResult.isSuccess(result) ? resolve(result.value, settings) : null
  const shown = now?.shown ?? settings
  const id = shown.model
  // From the first change on, everything shown is what is asked for.
  const set = (patch: Partial<Settings>) => account && onChange(account, { ...shown, ...patch })

  // The user may have gone to sign in, install the agent or get a local model.
  const registry = useContext(RegistryContext)
  const retry = () => {
    for (const [accountId, result] of results)
      if (!result.waiting && (AsyncResult.isFailure(result) || isEmpty(result)))
        registry.refresh(modelsAtom({ projectId, accountId }))
  }
  useEffect(() => {
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  })
  // Coming back from Settings can be so quick that the old answer is still there.
  useEffect(retry, [])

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
    <>
      <ModelMenu
        provider={provider}
        account={thread.account}
        current={id}
        label={account ? (hasTwo ? `${model} · ${account.name}` : model) : 'Account removed'}
        {...(now?.gone.model && { mark: NOT_OFFERED })}
        disabled={disabled}
        lists={modelLists(accounts, results, thread.account)}
        onPick={pick}
      />
      {efforts.length > 0 && (
        <span
          className="relative flex items-center has-enabled:hover:text-text"
          title={
            now?.gone.effort
              ? `${model} doesn’t offer this level, so the agent may ignore it.`
              : 'How long it thinks. More gives better answers, but slower, and uses more of your plan.'
          }
        >
          <select
            aria-label="Effort"
            value={shown.effort ?? ''}
            disabled={disabled}
            className="field-sizing-content appearance-none rounded bg-transparent py-1 pr-5"
            onChange={(event) => set({ effort: event.target.value || null })}
          >
            {!efforts.includes(shown.effort ?? '') && (
              <option value={shown.effort ?? ''}>
                {(shown.effort ?? 'Default effort') + (now?.gone.effort ? ` ${NOT_OFFERED}` : '')}
              </option>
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
        <span title="How fast it answers. Faster uses more of your plan.">
          <Segments
            label="Speed"
            options={speeds}
            value={shown.speed}
            disabled={disabled}
            onChange={(speed) => set({ speed })}
          />
        </span>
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
      <Switch
        label="Plan first"
        title="Proposes what to do, and changes nothing yet (⇧Tab)"
        checked={planning}
        disabled={disabled}
        onChange={onPlanning}
      />
      <PermissionSelect permission={permission} disabled={disabled} onChange={onPermission} />
      {context && <ContextBar context={context} threadId={thread.id} provider={provider} accounts={accounts} />}
    </>
  )
}
