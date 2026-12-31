import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import {
  type Account,
  type AccountId,
  type Catalog,
  type Model,
  PERSISTENT,
  type Permission,
  PROVIDER_NAMES,
  type Provider,
  type Settings,
  type Thread,
  UNSET,
} from '../shared/domain.ts'
import { catalogsAtom, modelsAtom, refreshModels } from './backend.ts'
import { ContextBar } from './ContextBar.tsx'
import { ModelMenu } from './ModelMenu.tsx'
import { modelLists } from './modelLists.ts'
import { PlainSelect } from './PlainSelect.tsx'
import { aboutPermission, aboutPlanning } from './permissions.ts'
import { Segments, Switch } from './Switch.tsx'
import { resolve, withModel } from './settings.ts'

const PERMISSIONS: Record<Permission, string> = { ask: 'Ask first', edit: 'Edit files', full: 'Full access' }

const PLAN = 'plan'

/** Planning goes on until a permission is picked, or the plan is built. */
export const PermissionSelect = (props: {
  readonly provider: Provider
  readonly permission: Permission
  readonly planning: boolean
  /** What else switches planning. */
  readonly planKeys?: string
  readonly disabled: boolean
  readonly onPlan: () => void
  readonly onPermission: (permission: Permission) => void
}) => {
  const { disabled, permission, planKeys, planning, provider } = props
  const aboutPlan = `${aboutPlanning(provider, permission)}${planKeys ? ` (${planKeys})` : ''}`
  return (
    <PlainSelect
      aria-label="Permissions"
      title={planning ? aboutPlan : aboutPermission(provider, permission)}
      className={permission === 'full' ? 'text-warn' : ''}
      value={planning ? PLAN : permission}
      disabled={disabled}
      onChange={({ target: { value } }) => (value === PLAN ? props.onPlan() : props.onPermission(value as Permission))}
    >
      <option value={PLAN} title={aboutPlan}>
        {planning ? `Plan first, then ${PERMISSIONS[permission]}` : 'Plan first'}
      </option>
      {Object.entries(PERMISSIONS).map(([id, name]) => (
        <option key={id} value={id} title={aboutPermission(provider, id as Permission)}>
          {name}
        </option>
      ))}
    </PlainSelect>
  )
}

const NOT_OFFERED = '(not offered)'

const isEmpty = (result: AsyncResult.AsyncResult<Catalog, unknown>) =>
  AsyncResult.isSuccess(result) && result.value.models.length === 0

/** An agent's model, and how long it thinks. */
export const ModelChoice = (props: {
  readonly agent: Pick<Thread, 'account' | 'projectId' | 'provider' | 'settings'>
  readonly accounts: ReadonlyArray<Account>
  readonly disabled: boolean
  readonly onChange: (account: Account, settings: Settings) => void
}) => {
  const { accounts, disabled, onChange } = props
  const { account: accountId, projectId, provider, settings } = props.agent
  const registry = useContext(RegistryContext)
  const account = accounts.find(({ id }) => id === accountId)
  const results = useAtomValue(catalogsAtom(projectId))
  const result = results.get(accountId)
  const now = result && AsyncResult.isSuccess(result) ? resolve(result.value, settings, provider) : null
  const shown = now?.shown ?? settings
  const id = shown.model
  const pick = (next: Account, model: Model) => {
    const catalog = results.get(next.id)
    if (!catalog || !AsyncResult.isSuccess(catalog)) return
    onChange(next, withModel(next.id === accountId ? shown : resolve(catalog.value, UNSET, next.provider).shown, model))
  }
  const { efforts = [], ultracode = false } = now?.model ?? {}
  const model = now?.model?.name ?? id ?? `${PROVIDER_NAMES[provider]} default`
  // Codex has it instead of an effort, Claude beside one.
  const isUltra = ultracode && shown.ultracode === true && provider === 'codex'
  const hasTwo = accounts.filter((other) => other.provider === provider).length > 1
  return (
    <>
      <ModelMenu
        provider={provider}
        account={accountId}
        current={id}
        label={account ? (hasTwo ? `${model} · ${account.name}` : model) : 'Account removed'}
        {...(now?.gone.model && { mark: NOT_OFFERED })}
        disabled={disabled}
        lists={modelLists(accounts, results, accountId)}
        onOpen={() => refreshModels(registry, projectId, results)}
        onPick={pick}
      />
      {efforts.length > 0 && (
        <PlainSelect
          aria-label="Effort"
          title={
            isUltra
              ? 'Ultracode decides how long it thinks.'
              : now?.gone.effort
                ? `${model} doesn’t offer this level, so the agent may ignore it.`
                : shown.effort === PERSISTENT
                  ? 'Goes on for up to a day, and can use far more of your plan.'
                  : `How long it thinks. More gives better answers, but slower${provider === 'local' ? '' : ', and uses more of your plan'}.`
          }
          value={shown.effort ?? ''}
          disabled={disabled || isUltra}
          // From the first change on, everything shown is what is asked for.
          onChange={({ target }) => account && onChange(account, { ...shown, effort: target.value || null })}
        >
          {!efforts.includes(shown.effort ?? '') && (
            <option value={shown.effort ?? ''}>
              {(shown.effort ?? 'Default effort') + (now?.gone.effort ? ` ${NOT_OFFERED}` : '')}
            </option>
          )}
          {efforts.map((effort) => (
            <option key={effort}>{effort}</option>
          ))}
        </PlainSelect>
      )}
    </>
  )
}

/** Which account and model answer the next message, how, and with how much room left. */
export const AgentPicker = ({
  thread,
  accounts,
  disabled,
  onChange,
  onPermission,
  onPlan,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly disabled: boolean
  readonly onChange: (account: Account, settings: Settings) => void
  readonly onPermission: (permission: Permission) => void
  readonly onPlan: () => void
}) => {
  const { permission, planning, projectId, provider, settings } = thread
  // After a switch the next message starts a new conversation.
  const context = thread.providerThreadOf === thread.account ? thread.context : null
  const account = accounts.find(({ id }) => id === thread.account)
  const results = useAtomValue(catalogsAtom(projectId))
  const result = results.get(thread.account)
  const now = result && AsyncResult.isSuccess(result) ? resolve(result.value, settings, provider) : null
  const shown = now?.shown ?? settings
  // From the first change on, everything shown is what is asked for.
  const set = (patch: Partial<Settings>) => account && onChange(account, { ...shown, ...patch })

  // The user may have gone to sign in, install the agent or get a local model.
  const registry = useContext(RegistryContext)
  // Only of the account in use, as each can take a new process. The menu asks for all.
  const isOld = (id: AccountId, result: AsyncResult.AsyncResult<Catalog, unknown>) =>
    id === thread.account && AsyncResult.isSuccess(result) && Date.now() - result.timestamp > 5 * 60_000
  const retry = () => {
    for (const [accountId, result] of results)
      if (!result.waiting && (AsyncResult.isFailure(result) || isEmpty(result) || isOld(accountId, result)))
        registry.refresh(modelsAtom({ projectId, accountId }))
  }
  useEffect(() => {
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  })
  // Coming back from Settings can be so quick that the old answer is still there.
  useEffect(retry, [])

  const { speeds = [], ultracode = false } = now?.model ?? {}
  const [normal, fast] = speeds
  return (
    <>
      <ModelChoice agent={thread} accounts={accounts} disabled={disabled} onChange={onChange} />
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
          title={`${PROVIDER_NAMES[provider]} plans the work and runs many subagents. Uses far more of your plan.`}
          checked={shown.ultracode ?? false}
          disabled={disabled}
          onChange={(on) => set({ ultracode: on })}
        />
      )}
      <PermissionSelect
        provider={provider}
        permission={permission}
        planning={planning}
        planKeys="⇧Tab"
        disabled={disabled}
        onPlan={onPlan}
        onPermission={onPermission}
      />
      {context && <ContextBar context={context} threadId={thread.id} provider={provider} accounts={accounts} />}
    </>
  )
}
