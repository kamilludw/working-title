import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import type { Shortcuts } from '../shared/commands.ts'
import { type Account, AccountId, type Grant, type HostedProvider, type Provider } from '../shared/domain.ts'
import { About } from './About.tsx'
import { AppearanceSettings } from './AppearanceSettings.tsx'
import { dayMomentOf } from './amounts.ts'
import { type Call, preferencesAtom, signInAtom, statusAtom, usageAtom, workspaceAtom } from './backend.ts'
import { CopyButton } from './CopyButton.tsx'
import { messageOf } from './call.ts'
import { GeneralSettings } from './GeneralSettings.tsx'
import { HealthPage } from './HealthPage.tsx'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { NotificationSettings } from './NotificationSettings.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { RenameInput } from './RenameInput.tsx'
import { SharedContext } from './SharedContext.tsx'
import { ShortcutSettings } from './ShortcutSettings.tsx'
import { SidebarFrame } from './SidebarFrame.tsx'
import { Switch } from './Switch.tsx'
import { Templates } from './Templates.tsx'
import { UsageDetails } from './Usage.tsx'
import { UsagePage } from './UsagePage.tsx'

const BUTTON = 'rounded border border-line px-2 py-0.5 hover:bg-panel'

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
  // However it ends, even by leaving Settings: the old login may be gone.
  const refreshUsage = useAtomRefresh(usageAtom(accountId))
  useEffect(() => refreshUsage, [refreshUsage])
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

/** How to sign the user's own login in, which the app never does. */
export const OwnSignIn = ({ command }: { readonly command: string }) => (
  <div className="flex items-center gap-1 text-muted">
    <p className="min-w-0 break-words">
      Run <code>{command}</code> in a terminal.
    </p>
    <CopyButton label="Copy the command" text={command} />
  </div>
)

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
            savesOnLeaving
            onDone={(next) => {
              props.onRenaming(false)
              if (next !== null) void call((client) => client('RenameAccount', { accountId, name: next }))
            }}
          />
        ) : (
          <>
            <h2 className="max-w-60 truncate font-semibold">{name}</h2>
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
      {value?._tag === 'SignedOut' && value.command !== null && <OwnSignIn command={value.command} />}
      {failure !== null && <p className="text-bad">{failure}</p>}
      {login?.endsAt !== undefined && !signingIn && !removing && (
        <p className="text-muted">The sign-in ends by {dayMomentOf(login.endsAt)}, or up to three days before.</p>
      )}
      {login && !signingIn && !removing && <UsageDetails account={account} />}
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

/** One of the sections in the sidebar. */
export type SettingsSection =
  | Provider
  | 'general'
  | 'health'
  | 'usage'
  | 'permissions'
  | 'context'
  | 'templates'
  | 'notifications'
  | 'appearance'
  | 'shortcuts'

const PROVIDERS: ReadonlyArray<{ readonly section: SettingsSection; readonly name: string; readonly icon: ReactNode }> =
  [
    { section: 'codex', name: 'OpenAI', icon: <ProviderIcon provider="codex" /> },
    { section: 'claude', name: 'Anthropic', icon: <ProviderIcon provider="claude" /> },
    { section: 'local', name: 'Local models', icon: <ProviderIcon provider="local" /> },
  ]

const OTHERS: ReadonlyArray<{ readonly section: SettingsSection; readonly name: string; readonly icon: IconName }> = [
  { section: 'general', name: 'General', icon: 'gear' },
  { section: 'usage', name: 'Usage', icon: 'chart' },
  { section: 'permissions', name: 'Permissions', icon: 'shield' },
  { section: 'context', name: 'Shared context', icon: 'files' },
  { section: 'templates', name: 'Templates', icon: 'bookmark' },
  { section: 'notifications', name: 'Notifications', icon: 'bell' },
  { section: 'appearance', name: 'Appearance', icon: 'contrast' },
  { section: 'shortcuts', name: 'Shortcuts', icon: 'keyboard' },
  { section: 'health', name: 'Health', icon: 'pulse' },
]

const SectionButton = (props: {
  readonly icon: ReactNode
  readonly name: string
  readonly current: boolean
  readonly onSelect: () => void
}) => (
  <button
    type="button"
    data-row
    aria-current={props.current}
    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-line/60 aria-[current=true]:bg-line"
    onClick={props.onSelect}
  >
    {props.icon}
    {props.name}
  </button>
)

export const SettingsSidebar = (props: {
  readonly section: SettingsSection
  readonly onSelect: (section: SettingsSection) => void
  readonly onBack: () => void
}) => {
  const [open, setOpen] = useState(true)
  return (
    <SidebarFrame aria-label="Settings">
      <div className="flex-1 overflow-y-auto px-2">
        <button
          type="button"
          data-row
          className="mb-2 flex w-full items-center gap-2 rounded px-2 py-1 text-left text-muted hover:text-text"
          onClick={props.onBack}
        >
          <Icon name="chevron" className="rotate-180" />
          Back
        </button>
        <h2 className="flex pb-1 font-semibold">
          <button
            type="button"
            data-row
            aria-expanded={open}
            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left"
            onClick={() => setOpen(!open)}
          >
            <Icon name="chevron" className={`text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
            Providers
          </button>
        </h2>
        {open && (
          <ul>
            {PROVIDERS.map(({ icon, name, section }) => (
              <li key={section}>
                <SectionButton
                  icon={icon}
                  name={name}
                  current={section === props.section}
                  onSelect={() => props.onSelect(section)}
                />
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          {OTHERS.map(({ icon, name, section }) => (
            <SectionButton
              key={section}
              icon={<Icon name={icon} />}
              name={name}
              current={section === props.section}
              onSelect={() => props.onSelect(section)}
            />
          ))}
        </div>
      </div>
    </SidebarFrame>
  )
}

const LOCAL = AccountId.make('local')
const LocalModels = () => {
  const status = useAtomValue(statusAtom(LOCAL))
  const refresh = useAtomRefresh(statusAtom(LOCAL))
  return (
    <div className="space-y-2">
      {AsyncResult.isFailure(status) ? (
        <p className="text-bad">{messageOf(status.cause)}</p>
      ) : (
        <p>{AsyncResult.isSuccess(status) && status.value._tag === 'SignedIn' ? status.value.as : 'Looking…'}</p>
      )}
      <button type="button" className={BUTTON} onClick={refresh}>
        Look again
      </button>
      <p className="text-muted">
        Models that run on this Mac in Ollama, LM Studio or Splash, used through Codex. They need no login. They are
        among the models of a chat once there are any. Give a model a context of 64k or more, or it loses track.
      </p>
    </div>
  )
}

const ACCOUNTS: Record<HostedProvider, string> = {
  codex: 'Codex’s accounts and how much of each plan is used. The first is this Mac’s own login; change it in Codex.',
  claude:
    'Claude’s accounts and how much of each plan is used. The first is this Mac’s own login; change it in Claude.',
}

/** The names of Claude's accounts whose own settings have turned guesses off, which the app leaves so. */
const noGuessesAtom = Atom.make((get) =>
  AsyncResult.getOrElse(get(workspaceAtom), () => ({ accounts: [] as ReadonlyArray<Account> })).accounts.flatMap(
    ({ id, name, provider }) => {
      const status = provider === 'claude' ? get(statusAtom(id)) : null
      return status && AsyncResult.isSuccess(status) && status.value.noGuesses ? [name] : []
    },
  ),
)

const Shortening = ({ call }: { readonly call: (request: Call) => Promise<boolean> }) => {
  const preferences = useAtomValue(preferencesAtom)
  return (
    <div className="pt-4">
      <div className="w-fit">
        <Switch
          label="Summarise long chats while you are away"
          checked={AsyncResult.isSuccess(preferences) && preferences.value.shortening.on}
          disabled={!AsyncResult.isSuccess(preferences)}
          onChange={(on) => void call((client) => client('SetPreferences', { changes: { shortening: { on } } }))}
        />
      </div>
      <About>
        Claude reads a chat again at a tenth of the cost for an hour, and after that in full. With this on, a copy of a
        chat over 200,000 tokens is summarised after 50 quiet minutes, which counts towards your plan. If you come back
        after the hour, the chat goes on from the summary, which leaves out details. It says so there, and one click
        takes the whole conversation back.
      </About>
    </div>
  )
}

const Guesses = ({ call, count }: { readonly count: number; readonly call: (request: Call) => Promise<boolean> }) => {
  const preferences = useAtomValue(preferencesAtom)
  const off = useAtomValue(noGuessesAtom)
  const isOff = off.length === count
  return (
    <div className="pt-4">
      <div className="w-fit">
        <Switch
          label="Guess your next message"
          checked={!isOff && AsyncResult.isSuccess(preferences) && preferences.value.guesses.on}
          disabled={isOff || !AsyncResult.isSuccess(preferences)}
          onChange={(on) => void call((client) => client('SetPreferences', { changes: { guesses: { on } } }))}
        />
      </div>
      <About>
        After a turn Claude guesses what you write next, such as “commit this”. It stands in grey in the empty message
        box, and Tab takes it. Each guess is a small request that counts towards your plan, also when none is shown. In
        a chat that is already running, off counts from your next message, and on once its Claude starts again.
      </About>
      {off.length > 0 && (
        <p className="pt-1 text-muted">
          Turned off in Claude’s own settings{isOff ? '' : ` for ${off.join(' and ')}`}, so it stays off
          {isOff ? '' : ' there'}.
        </p>
      )}
    </div>
  )
}

const Accounts = (props: {
  readonly provider: HostedProvider
  readonly accounts: ReadonlyArray<Account>
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const { call, provider } = props
  const [renaming, setRenaming] = useState<AccountId | null>(null)
  const accounts = props.accounts.filter((account) => account.provider === provider)
  const [own] = accounts
  return (
    <div data-keep>
      <p className="pb-2 text-muted">{ACCOUNTS[provider]}</p>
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
        <button
          type="button"
          data-otherwise
          className={BUTTON}
          onClick={() =>
            void call((client) =>
              client('AddAccount', { provider }).pipe(Effect.tap(({ id }) => Effect.sync(() => setRenaming(id)))),
            )
          }
        >
          Add account
        </button>
      )}
      <About>
        {accounts.length < 2 && 'A second login, say for work, with its own usage and settings. '}
        You choose between two accounts where you choose the model of a chat.
      </About>
      {provider === 'claude' && <Guesses count={accounts.length} call={call} />}
      {provider === 'claude' && <Shortening call={call} />}
    </div>
  )
}

const Permissions = (props: {
  readonly grants: ReadonlyArray<Grant>
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const [saving, setSaving] = useState(false)
  const toggle = (grant: Grant) => ({
    checked: props.grants.includes(grant),
    disabled: saving,
    onChange: async (on: boolean) => {
      setSaving(true)
      await props.call((client) => client('SetGrant', { grant, on }))
      setSaving(false)
    },
  })
  return (
    <div className="space-y-4">
      <p className="text-muted">What agents may do in every chat. Counts from the next message.</p>
      <div>
        <div className="w-fit">
          <Switch label="Memory" {...toggle('memory')} />
        </div>
        <About>
          Agents may write down what they learn about a project, for all later chats, without asking you each time. When
          this is off they ask first, except with Full access, and Codex also with Edit files.
        </About>
      </div>
      <div>
        <div className="w-fit">
          <Switch label="Chrome" {...toggle('chrome')} />
        </div>
        <About>
          Claude may use pages in your Chrome, signed in as you. Each new site asks first, except with Full access.
          Needs the Claude extension, signed in to the same account.
        </About>
      </div>
    </div>
  )
}

export const Settings = (props: {
  readonly section: SettingsSection
  readonly accounts: ReadonlyArray<Account>
  readonly grants: ReadonlyArray<Grant>
  readonly shortcuts: Shortcuts
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const { section } = props
  const name = [...PROVIDERS, ...OTHERS].find((other) => other.section === section)?.name
  return (
    <section aria-label={name} className="@container flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-11 shrink-0 items-center border-b border-line px-5">
        <h1 className="font-semibold">{name}</h1>
      </header>
      <div className="flex-1 overflow-y-auto [--bars:calc(100cqw-100%)] [scrollbar-gutter:stable_both-edges]">
        {/* The room for a scroll bar comes off the edges, as in a chat. */}
        <div className="mx-auto max-w-[calc(48rem-var(--bars))] px-[calc((2.5rem-var(--bars))/2)] py-4">
          {section === 'general' ? (
            <GeneralSettings call={props.call} />
          ) : section === 'health' ? (
            <HealthPage />
          ) : section === 'local' ? (
            <LocalModels />
          ) : section === 'context' ? (
            <SharedContext />
          ) : section === 'templates' ? (
            <>
              <p className="pb-2 text-muted">
                Messages that you send often. Start a message with / to choose one: it fills the box, and you send it.{' '}
                {'{{ticket}}'}, {'{{branch}}'}, {'{{selection}}'} and {'{{clipboard}}'} are filled in. These are for
                every project; a project’s page has its own.
              </p>
              <Templates projectId={null} />
            </>
          ) : section === 'usage' ? (
            <UsagePage />
          ) : section === 'permissions' ? (
            <Permissions grants={props.grants} call={props.call} />
          ) : section === 'notifications' ? (
            <NotificationSettings call={props.call} />
          ) : section === 'appearance' ? (
            <AppearanceSettings />
          ) : section === 'shortcuts' ? (
            <ShortcutSettings shortcuts={props.shortcuts} call={props.call} />
          ) : (
            <Accounts key={section} provider={section} accounts={props.accounts} call={props.call} />
          )}
        </div>
      </div>
    </section>
  )
}
