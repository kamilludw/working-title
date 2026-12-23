import { useAtom, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  type Account,
  type Approval,
  type ApprovalId,
  accountLabel,
  type Decision,
  isActive,
  type Permission,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
} from '../shared/domain.ts'
import { toHandOver } from '../shared/transcript.ts'
import { AgentPicker } from './AgentPicker.tsx'
import { type Call, transcriptAtom } from './backend.ts'
import { IconButton } from './Icon.tsx'
import { ItemView } from './ItemView.tsx'
import { markedIn } from './matching.ts'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { RenameInput } from './RenameInput.tsx'
import { draftAtom, targetAtom } from './ui.ts'
import { useCommands } from './useCommands.ts'

const DECISIONS: Record<Decision, string> = {
  accept: 'Allow once',
  acceptForSession: 'Allow for this session',
  decline: 'Decline',
}

const ApprovalCard = (props: {
  readonly approval: Approval
  readonly onDecide: (decision: Decision) => Promise<boolean>
}) => {
  const { approval } = props
  const [busy, setBusy] = useState(false)
  const decide = async (decision: Decision) => {
    setBusy(true)
    if (!(await props.onDecide(decision))) setBusy(false)
  }
  return (
    <section aria-label={approval.title} className="space-y-2 rounded-lg border border-warn p-3">
      <h3 className="font-semibold">{approval.title}</h3>
      {approval.detail && (
        <pre className="max-h-60 overflow-auto font-mono text-xs whitespace-pre-wrap">{approval.detail}</pre>
      )}
      {approval.reason && <p className="text-muted">{approval.reason}</p>}
      <div className="flex flex-wrap gap-2">
        {approval.options.map((option) => (
          <button
            key={option}
            type="button"
            disabled={busy}
            className="rounded border border-line px-3 py-1 hover:bg-panel disabled:opacity-50"
            onClick={() => decide(option)}
          >
            {DECISIONS[option]}
          </button>
        ))}
      </div>
    </section>
  )
}

/** The new name in `/rename new name`, empty without one. Null for any other message. */
const renameCommand = (text: string) => {
  const [command, ...rest] = text.trim().split(/\s+/)
  return command === '/rename' ? rest.join(' ') : null
}

const Composer = (props: {
  readonly input: RefObject<HTMLTextAreaElement | null>
  readonly thread: Thread
  readonly active: boolean
  readonly onSend: (text: string) => Promise<boolean>
  readonly onStop: () => void
}) => {
  const [text, setText] = useAtom(draftAtom(props.thread.id))
  const [sending, setSending] = useState(false)
  // Renaming doesn't involve the agent, so it needn't wait for it.
  const blocked = (props.active && renameCommand(text) === null) || sending || text.trim() === ''
  const menu = useId()
  const [closed, setClosed] = useState(false)
  const [moved, setMoved] = useState<string | null>(null)
  const option = useRef<HTMLDivElement>(null)
  const query = closed ? null : (/^\/(\S*)$/.exec(text)?.[1] ?? null)
  const { projectId, account: accountId, provider } = props.thread
  const { commands, note } = useCommands({ projectId, accountId }, query)
  const marked = markedIn(commands, query ?? '', moved)
  const command = commands[marked]
  // Not on every render, or the user couldn't scroll while the agent works.
  useLayoutEffect(() => {
    option.current?.scrollIntoView({ block: 'nearest' })
  }, [command?.name, query])
  const change = (value: string) => {
    setClosed(false)
    setMoved(null)
    setText(value)
  }
  const send = async () => {
    if (blocked) return
    setSending(true)
    if (await props.onSend(text)) change('')
    setSending(false)
  }
  const choose = (name: string) => {
    change(`/${name} `)
    props.input.current?.focus()
  }
  /** Whether the menu took the key. */
  const inMenu = ({ key, nativeEvent, shiftKey }: KeyboardEvent) => {
    if (query === null || nativeEvent.isComposing) return false
    const next = { ArrowDown: commands[marked + 1] ?? commands[0], ArrowUp: commands[marked - 1] ?? commands.at(-1) }[
      key
    ]
    // A name that is complete needs no more than Enter.
    const picked = { Enter: command?.name === query ? undefined : command, Tab: command ?? commands[0] }[key]
    if (next) setMoved(next.name)
    else if (key === 'Escape') setClosed(true)
    else if (picked && !shiftKey) choose(picked.name)
    else return false
    return true
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (inMenu(event)) return event.preventDefault()
    // `isComposing`: Enter also confirms a word in Japanese, Chinese and Korean input.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    // An Enter held down from elsewhere, say after renaming the thread, must not send the draft.
    if (!event.repeat) void send()
  }
  return (
    <div className="mx-auto flex w-full max-w-3xl items-end gap-2 px-5 pb-2">
      <div className="relative flex min-w-0 flex-1">
        {(commands.length > 0 || note !== null) && (
          <div className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-panel p-1 text-xs shadow-lg">
            <div id={menu} role="listbox" aria-label="Commands">
              {commands.map(({ description, name }, index) => (
                // biome-ignore lint/a11y/useKeyWithClickEvents: the message box has the focus and the keys.
                <div
                  key={name}
                  ref={index === marked ? option : null}
                  id={`${menu}-${index}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === marked}
                  className="flex cursor-default gap-3 rounded px-2 py-1 aria-selected:bg-line"
                  title={description}
                  // Keeps the focus in the message box.
                  onPointerDown={(event) => event.preventDefault()}
                  onPointerMove={() => setMoved(name)}
                  onClick={() => choose(name)}
                >
                  <span className="shrink-0">/{name}</span>
                  <span className="truncate text-muted">{description}</span>
                </div>
              ))}
            </div>
            {note !== null && (
              <p role="status" className="px-2 py-1 text-muted">
                {note}
              </p>
            )}
          </div>
        )}
        <textarea
          ref={props.input}
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={commands.length > 0 ? menu : undefined}
          aria-activedescendant={command && `${menu}-${marked}`}
          placeholder={`Ask ${PROVIDER_NAMES[provider]} to do something`}
          className="field-sizing-content max-h-60 min-h-11 flex-1 resize-none rounded-lg border border-line bg-panel px-3 py-2.5"
          value={text}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => setClosed(true)}
        />
      </div>
      {props.active ? (
        <button type="button" className="h-11 rounded-lg border border-line px-4 hover:bg-panel" onClick={props.onStop}>
          Stop
        </button>
      ) : (
        <button
          type="button"
          disabled={blocked}
          className="h-11 rounded-lg bg-accent px-4 text-bg disabled:opacity-40"
          onClick={send}
        >
          Send
        </button>
      )}
    </div>
  )
}

export const ThreadView = ({
  thread: saved,
  accounts,
  call,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const result = useAtomValue(transcriptAtom(saved.id))
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const following = useRef(true)
  const [target, setTarget] = useAtom(targetAtom)
  // Shown at once: this is the only place that changes it.
  const [chosen, setChosen] = useState<Partial<
    Pick<Thread, 'provider' | 'account' | 'settings' | 'permission'>
  > | null>(null)
  const [renaming, setRenaming] = useState(false)
  const saving = useRef(Promise.resolve(true))
  const thread = { ...saved, ...chosen }
  const threadId = thread.id
  const agent = PROVIDER_NAMES[thread.provider]
  const transcript = AsyncResult.isSuccess(result) ? result.value : null
  const newcomer =
    transcript &&
    thread.providerThreadOf !== null &&
    thread.providerThreadOf !== thread.account &&
    toHandOver(transcript.items).length > 0
      ? accounts.find(({ id }) => id === thread.account)
      : undefined

  // Follow new output, unless the user scrolled up to read.
  useLayoutEffect(() => {
    if (!transcript) return
    if (target?.threadId === threadId) {
      following.current = false
      const item = scroller.current?.querySelector(`[data-item="${CSS.escape(target.itemId)}"]`)
      item?.scrollIntoView({ block: 'start' })
      const outlineOffset = '4px'
      item?.firstElementChild?.animate(
        [
          { outline: '2px solid var(--accent)', outlineOffset },
          { outline: '2px solid transparent', outlineOffset },
        ],
        2_000,
      )
      setTarget(null)
    } else if (following.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [transcript, target])

  useEffect(() => input.current?.focus(), [])

  const save = (choice: NonNullable<typeof chosen>, request: Call) => {
    setChosen({ ...chosen, ...choice })
    const save = saving.current
      .then(() => call(request))
      .then((done) => {
        if (!done) setChosen(null)
        return done
      })
    saving.current = save
    // Only a message that was already waiting is held back.
    void save.then((done) => {
      if (!done && saving.current === save) saving.current = Promise.resolve(true)
    })
  }
  const configure = ({ id: accountId, provider }: Account, settings: Settings) =>
    save({ provider, account: accountId, settings }, (client) =>
      client('ConfigureThread', { threadId, accountId, settings }),
    )
  const permit = (permission: Permission) =>
    save({ permission }, (client) => client('SetPermission', { threadId, permission }))
  const rename = (title: string | null) => {
    setRenaming(false)
    if (title !== null) void call((client) => client('RenameThread', { threadId, title }))
  }
  const send = async (text: string) => {
    const title = renameCommand(text)
    if (title === '') {
      setRenaming(true)
      return true
    }
    if (title !== null) return call((client) => client('RenameThread', { threadId, title }))
    if (!(await saving.current)) return false
    following.current = true
    return call((client) => client('SendTurn', { threadId, text }))
  }
  const respond = async (approvalId: ApprovalId, decision: Decision) => {
    const done = await call((client) => client('Respond', { threadId, approvalId, decision }))
    // The button that had the focus is gone now.
    if (done) input.current?.focus()
    return done
  }

  return (
    <>
      <header className="drag flex h-11 shrink-0 items-center gap-2 border-b border-line px-5">
        <ProviderIcon provider={thread.provider} />
        {renaming ? (
          <RenameInput name={thread.title} focusAfter={input} onDone={rename} />
        ) : (
          <>
            <h1 className="truncate font-semibold">{thread.title}</h1>
            <IconButton icon="pencil" label="Rename" onClick={() => setRenaming(true)} />
            {thread.archived && <span className="shrink-0 text-xs text-muted">Archived</span>}
          </>
        )}
        <PanelButtons />
      </header>
      <div
        ref={scroller}
        className="flex-1 overflow-y-auto"
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        <div role="log" aria-label="Transcript" className="mx-auto max-w-3xl space-y-4 px-5 py-6">
          {AsyncResult.isFailure(result) && <p className="text-bad">Could not load this thread. Restart the app.</p>}
          {transcript?.items.map((item) => (
            <div key={item.id} data-item={item.id} className="scroll-mt-6 empty:hidden">
              <ItemView item={item} />
            </div>
          ))}
          {transcript?.approvals.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              onDecide={(decision) => respond(approval.id, decision)}
            />
          ))}
          {(thread.state._tag === 'Starting' || thread.state._tag === 'Running') && (
            <p role="status" className="text-muted">
              {thread.state._tag === 'Starting' ? `Starting ${agent}…` : 'Working…'}
            </p>
          )}
        </div>
      </div>
      {newcomer && (
        <p className="mx-auto w-full max-w-3xl px-5 pb-2 text-xs text-warn">
          Your next message also sends this chat’s earlier messages to {accountLabel(newcomer, accounts)}.
        </p>
      )}
      <Composer
        input={input}
        thread={thread}
        active={isActive(thread.state)}
        onSend={send}
        onStop={() => void call((client) => client('Interrupt', { threadId }))}
      />
      <AgentPicker
        thread={thread}
        accounts={accounts}
        disabled={isActive(thread.state)}
        onChange={configure}
        onPermission={permit}
      />
    </>
  )
}
