import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  type Account,
  type Approval,
  type ApprovalId,
  accountLabel,
  type Decision,
  isActive,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
  type ThreadId,
} from '../shared/domain.ts'
import { toHandOver } from '../shared/transcript.ts'
import { AgentPicker } from './AgentPicker.tsx'
import { type Call, transcriptAtom } from './backend.ts'
import { IconButton } from './Icon.tsx'
import { ItemView } from './ItemView.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { RenameInput } from './RenameInput.tsx'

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

const Composer = (props: {
  readonly input: RefObject<HTMLTextAreaElement | null>
  readonly agent: string
  readonly active: boolean
  readonly draft: string
  readonly onDraft: (text: string) => void
  readonly onSend: (text: string) => Promise<boolean>
  readonly onStop: () => void
}) => {
  const [text, setText] = useState(props.draft)
  const [sending, setSending] = useState(false)
  const blocked = props.active || sending || text.trim() === ''
  const change = (value: string) => {
    setText(value)
    props.onDraft(value)
  }
  const send = async () => {
    if (blocked) return
    setSending(true)
    if (await props.onSend(text)) change('')
    setSending(false)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    // `isComposing`: Enter also confirms a word in Japanese, Chinese and Korean input.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    // An Enter held down from elsewhere, say after renaming the thread, must not send the draft.
    if (!event.repeat) void send()
  }
  return (
    <div className="mx-auto flex w-full max-w-3xl items-end gap-2 px-5 pb-2">
      <textarea
        ref={props.input}
        aria-label="Message"
        placeholder={`Ask ${props.agent} to do something`}
        className="field-sizing-content max-h-60 min-h-11 flex-1 resize-none rounded-lg border border-line bg-panel px-3 py-2.5"
        value={text}
        onChange={(event) => change(event.target.value)}
        onKeyDown={onKeyDown}
      />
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
  drafts,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly call: (request: Call) => Promise<boolean>
  /** Unsent messages, kept while other threads are open. */
  readonly drafts: Map<ThreadId, string>
}) => {
  const result = useAtomValue(transcriptAtom(saved.id))
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const following = useRef(true)
  // Shown at once: this is the only place that changes it.
  const [chosen, setChosen] = useState<Pick<Thread, 'provider' | 'account' | 'settings'> | null>(null)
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
    if (transcript && following.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [transcript])

  useEffect(() => input.current?.focus(), [])

  const configure = ({ id: accountId, provider }: Account, settings: Settings) => {
    setChosen({ provider, account: accountId, settings })
    const save = saving.current
      .then(() => call((client) => client('ConfigureThread', { threadId, accountId, settings })))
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
  const rename = (title: string | null) => {
    setRenaming(false)
    if (title !== null) void call((client) => client('RenameThread', { threadId, title }))
  }
  const send = async (text: string) => {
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
          </>
        )}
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
            <ItemView key={item.id} item={item} />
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
        agent={agent}
        active={isActive(thread.state)}
        draft={drafts.get(threadId) ?? ''}
        onDraft={(text) => drafts.set(threadId, text)}
        onSend={send}
        onStop={() => void call((client) => client('Interrupt', { threadId }))}
      />
      <AgentPicker thread={thread} accounts={accounts} disabled={isActive(thread.state)} onChange={configure} />
    </>
  )
}
