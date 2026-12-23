import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect } from 'react'
import { type Model, PROVIDER_NAMES, Provider, type Settings, type Thread, UNSET } from '../shared/domain.ts'
import { modelsAtom } from './backend.ts'
import { Icon } from './Icon.tsx'
import { ModelMenu } from './ModelMenu.tsx'
import { Segments, Switch } from './Switch.tsx'
import { resolve, withModel } from './settings.ts'

/** Which agent and model answer the next message, and how. */
export const AgentPicker = ({
  thread,
  disabled,
  onChange,
}: {
  readonly thread: Thread
  readonly disabled: boolean
  readonly onChange: (provider: Provider, settings: Settings) => void
}) => {
  const { projectId, provider, settings } = thread
  const results = {
    codex: useAtomValue(modelsAtom.codex(projectId)),
    claude: useAtomValue(modelsAtom.claude(projectId)),
  }
  const result = results[provider]
  const now = AsyncResult.isSuccess(result) ? resolve(result.value, settings) : null
  const shown = now?.shown ?? settings
  const id = shown.model
  // From the first change on, everything shown is what is asked for.
  const set = (patch: Partial<Settings>) => onChange(provider, { ...shown, ...patch })

  // The user may have gone to sign in or install the agent.
  const refresh = {
    codex: useAtomRefresh(modelsAtom.codex(projectId)),
    claude: useAtomRefresh(modelsAtom.claude(projectId)),
  }
  const retry = () => {
    for (const p of Provider.literals) if (AsyncResult.isFailure(results[p]) && !results[p].waiting) refresh[p]()
  }
  useEffect(() => {
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  })

  const listOf = (p: Provider) => {
    const result = results[p]
    if (AsyncResult.isSuccess(result)) return { models: result.value.models, note: null }
    const [error] = AsyncResult.isFailure(result) ? Cause.prettyErrors(result.cause) : []
    return { models: [], note: AsyncResult.isInitial(result) ? 'Loading…' : (error?.message ?? 'Not available') }
  }
  const pick = (next: Provider, model: Model) => {
    const catalog = results[next]
    if (!AsyncResult.isSuccess(catalog)) return
    onChange(next, withModel(next === provider ? shown : resolve(catalog.value, UNSET).shown, model))
  }

  const { efforts = [], speeds = [], ultracode = false } = now?.model ?? {}
  const [normal, fast] = speeds
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-4 px-5 pb-3 text-xs text-muted">
      <ModelMenu
        provider={provider}
        current={id}
        label={now?.model?.name ?? id ?? `${PROVIDER_NAMES[provider]} default`}
        disabled={disabled}
        lists={{ codex: listOf('codex'), claude: listOf('claude') }}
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
