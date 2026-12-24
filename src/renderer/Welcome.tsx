import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect } from 'react'
import { type Account, type HostedProvider, PROVIDER_NAMES } from '../shared/domain.ts'
import { statusAtom } from './backend.ts'
import { messageOf } from './call.ts'
import { Icon, IconButton } from './Icon.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { OWN_SIGN_IN } from './Settings.tsx'

const Agent = ({ id, provider }: { readonly id: Account['id']; readonly provider: HostedProvider }) => {
  const status = useAtomValue(statusAtom(id))
  const refresh = useAtomRefresh(statusAtom(id))
  // The user may have gone to install it, or to sign in.
  useEffect(() => {
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  const isSignedIn = AsyncResult.isSuccess(status) && status.value._tag === 'SignedIn'
  const advice = AsyncResult.isFailure(status)
    ? messageOf(status.cause)
    : AsyncResult.isSuccess(status) && !isSignedIn
      ? OWN_SIGN_IN[provider]
      : null
  return (
    <li className="py-2">
      <div className="flex items-center gap-2">
        <ProviderIcon provider={provider} />
        <span className="flex-1">{PROVIDER_NAMES[provider]}</span>
        {isSignedIn && <Icon name="check" className="text-good" />}
        <span className="text-muted">
          {isSignedIn
            ? 'Signed in'
            : AsyncResult.isInitial(status)
              ? 'Checking…'
              : AsyncResult.isFailure(status)
                ? 'Not ready'
                : 'Not signed in'}
        </span>
      </div>
      {advice !== null && <p className="pl-6 text-xs text-muted">{advice}</p>}
    </li>
  )
}

/** The whole window while there is no project and no chat. */
export const Welcome = (props: {
  readonly accounts: ReadonlyArray<Account>
  readonly onAddProject: () => Promise<unknown>
  readonly onNewScratchChat: () => Promise<unknown>
  readonly onOpenSettings: () => void
}) => (
  <section aria-label="Welcome" className="flex flex-1 flex-col">
    <header className="drag flex h-11 shrink-0 items-center justify-end px-2">
      <IconButton icon="gear" label="Settings" onClick={props.onOpenSettings} />
    </header>
    <div className="drag grid flex-1 place-items-center overflow-y-auto pb-11">
      <div className="w-80 space-y-5">
        <h1 className="text-center font-semibold">Add a project folder to start.</h1>
        <ul className="divide-y divide-line border-y border-line">
          {props.accounts.map(
            ({ id, kind, provider }) =>
              kind === 'own' && provider !== 'local' && <Agent key={id} id={id} provider={provider} />,
          )}
        </ul>
        <div className="flex gap-2">
          <button
            type="button"
            // biome-ignore lint/a11y/noAutofocus: it is what most come here for.
            autoFocus
            className="flex-1 rounded bg-accent px-3 py-1.5 text-bg"
            onClick={props.onAddProject}
          >
            Add project
          </button>
          <button
            type="button"
            className="flex-1 rounded border border-line px-3 py-1.5 hover:bg-panel"
            onClick={props.onNewScratchChat}
          >
            New scratch chat
          </button>
        </div>
      </div>
    </div>
  </section>
)
