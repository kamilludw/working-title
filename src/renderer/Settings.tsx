import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause, Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import type { Account, AccountId, Provider } from '../shared/domain.ts'
import { type Call, signInAtom, statusAtom } from './backend.ts'
import { Icon, IconButton } from './Icon.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { RenameInput } from './RenameInput.tsx'

const BUTTON = 'rounded border border-line px-2 py-0.5 hover:bg-panel'
const messageOf = (cause: Cause.Cause<unknown>) => Cause.prettyErrors(cause)[0]?.message ?? 'Something went wrong.'

/** Signs in while it is shown. */
const SignIn = (props: {
  readonly account: Account
  readonly call: (request: Call) => Promise<boolean>
  readonly onClose: () => void
}) => {
  const { id: accountId, provider } = props.account
  const result = useAtomValue(signInAtom(accountId))
  const code = useRef<HTMLInputElement>(null)
  const done = AsyncResult.isSuccess(result) && !result.waiting
  const { onClose } = props
  useEffect(() => {
    if (done) onClose()
  }, [done, onClose])

  if (AsyncResult.isFailure(result))
    return (
      <div className="flex items-center gap-2">
        <p role="alert" className="flex-1 text-bad">
          {messageOf(result.cause)}
        </p>
        <button type="button" className={BUTTON} onClick={onClose}>
          Close
        </button>
      </div>
    )
  const { link, rejected } = AsyncResult.isSuccess(result) ? result.value : { link: null, rejected: null }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const value = code.current?.value.trim()
    if (value) void props.call((client) => client('SubmitCode', { accountId, code: value }))
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <p role="status" className="flex-1 text-muted">
          Waiting for the browser…
        </p>
        {link !== null && (
          <button
            type="button"
            title="To sign in with another browser or a private window"
            className={BUTTON}
            onClick={() => window.bridge.copy(link)}
          >
            Copy link
          </button>
        )}
        <button type="button" className={BUTTON} onClick={onClose}>
          Cancel
        </button>
      </div>
      {provider === 'claude' && (
        <form className="flex items-center gap-2" onSubmit={submit}>
          <input
            ref={code}
            aria-label="Code"
            placeholder="Paste the code, if the browser shows one"
            autoComplete="off"
            className="min-w-0 flex-1 rounded border border-line bg-bg px-2 py-0.5"
          />
          <button type="submit" className={BUTTON}>
            Send
          </button>
        </form>
      )}
      {rejected !== null && <p className="text-bad">{rejected}</p>}
    </div>
  )
}

const OWN_SIGN_IN: Record<Provider, string> = {
  codex: 'Sign in with the ChatGPT app, or run `codex login` in a terminal.',
  claude: 'Sign in with the Claude app, or run `claude auth login` in a terminal.',
}

const AccountRow = (props: {
  readonly account: Account
  /** The first account of the same agent. */
  readonly own: Account
  readonly renaming: boolean
  readonly onRenaming: (renaming: boolean) => void
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const { account, call, own } = props
  const { id: accountId, name } = account
  const status = useAtomValue(statusAtom(accountId))
  const ownStatus = useAtomValue(statusAtom(own.id))
  const refresh = useAtomRefresh(statusAtom(accountId))
  const [signingIn, setSigningIn] = useState(false)
  const [removing, setRemoving] = useState<null | 'asking' | 'removing'>(null)
  const rename = useRef<HTMLButtonElement>(null)

  const value = AsyncResult.isSuccess(status) && !status.waiting ? status.value : null
  const login = value?._tag === 'SignedIn' ? value : null
  const same =
    account.kind === 'added' &&
    login !== null &&
    login.as !== null &&
    AsyncResult.isSuccess(ownStatus) &&
    ownStatus.value._tag === 'SignedIn' &&
    ownStatus.value.as === login.as

  // The user may have gone to install the agent, or to sign in with another login. Not during a sign-in here, whose own
  // check could get this older answer.
  const retry = () => {
    if (!status.waiting && !signingIn && !removing) refresh()
  }
  useEffect(() => {
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  })

  const remove = async () => {
    setRemoving('asking')
    if (await window.bridge.confirmRemoveAccount(name)) {
      setRemoving('removing')
      // It may be signed out already.
      if (!(await call((client) => client('RemoveAccount', { accountId })))) refresh()
    }
    setRemoving(null)
  }
  const failure = AsyncResult.isFailure(status) && !status.waiting ? messageOf(status.cause) : null
  const describe = () => {
    if (removing === 'removing') return 'Removing…'
    if (failure !== null) return ''
    if (value === null) return 'Checking…'
    return login ? (login.as ?? 'Signed in') : 'Not signed in'
  }
  return (
    <li className="space-y-2 border-t border-line py-2 first:border-t-0">
      <div className="flex min-h-7 items-center gap-2">
        {props.renaming ? (
          <RenameInput
            name={name}
            focusAfter={rename}
            onDone={(next) => {
              props.onRenaming(false)
              if (next !== null) void call((client) => client('RenameAccount', { accountId, name: next }))
            }}
          />
        ) : (
          <>
            <h4 className="max-w-60 truncate font-semibold">{name}</h4>
            <IconButton ref={rename} icon="pencil" label={`Rename ${name}`} onClick={() => props.onRenaming(true)} />
          </>
        )}
        <p className="min-w-0 flex-1 truncate text-right text-muted" title={login?.as ?? undefined}>
          {describe()}
        </p>
        {account.kind === 'added' && !signingIn && !removing && (
          <>
            <button
              type="button"
              disabled={status.waiting}
              className={`${BUTTON} disabled:opacity-50`}
              onClick={() => setSigningIn(true)}
            >
              {login ? 'Sign in again' : 'Sign in'}
            </button>
            <IconButton icon="trash" label={`Remove ${name}`} onClick={remove} />
          </>
        )}
      </div>
      {account.kind === 'own' && value?._tag === 'SignedOut' && (
        <p className="text-muted">{OWN_SIGN_IN[account.provider]}</p>
      )}
      {failure !== null && <p className="text-bad">{failure}</p>}
      {same && <p className="text-warn">Both accounts use the same login. Sign in again to change this one.</p>}
      {signingIn && (
        <SignIn
          account={account}
          call={call}
          onClose={() => {
            setSigningIn(false)
            refresh()
          }}
        />
      )}
    </li>
  )
}

const Section = ({
  children,
  icon,
  name,
}: {
  readonly name: string
  readonly icon?: ReactNode
  readonly children: ReactNode
}) => (
  <section aria-label={name} className="rounded-lg border border-line p-3">
    <h3 className="flex items-center gap-2 pb-1 text-muted">
      {icon}
      {name}
    </h3>
    {children}
  </section>
)

const COMPANIES = [
  { provider: 'codex', name: 'OpenAI' },
  { provider: 'claude', name: 'Anthropic' },
] as const

export const Settings = (props: {
  readonly accounts: ReadonlyArray<Account>
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const { call } = props
  const [renaming, setRenaming] = useState<AccountId | null>(null)
  const add = (provider: Provider) =>
    void call((client) =>
      client('AddAccount', { provider }).pipe(Effect.tap(({ id }) => Effect.sync(() => setRenaming(id)))),
    )
  return (
    <>
      <header className="drag flex h-11 shrink-0 items-center border-b border-line px-5">
        <h1 className="font-semibold">Settings</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        <details open className="group mx-auto max-w-3xl px-5 py-4">
          <summary className="flex cursor-default list-none items-center gap-2 rounded py-1 font-semibold">
            <Icon name="chevron" className="text-muted transition-transform group-open:rotate-90" />
            Providers
          </summary>
          <div className="space-y-3 pt-2">
            {COMPANIES.map(({ name, provider }) => {
              const accounts = props.accounts.filter((account) => account.provider === provider)
              const [own] = accounts
              return (
                <Section key={provider} name={name} icon={<ProviderIcon provider={provider} />}>
                  <ul>
                    {own &&
                      accounts.map((account) => (
                        <AccountRow
                          key={account.id}
                          account={account}
                          own={own}
                          renaming={renaming === account.id}
                          onRenaming={(on) => setRenaming(on ? account.id : null)}
                          call={call}
                        />
                      ))}
                  </ul>
                  {accounts.length < 2 && (
                    <button type="button" className={BUTTON} onClick={() => add(provider)}>
                      Add account
                    </button>
                  )}
                </Section>
              )
            })}
            <Section name="Local models">
              <p className="text-muted">Coming later.</p>
            </Section>
          </div>
        </details>
      </div>
    </>
  )
}
