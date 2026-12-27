import { RegistryContext, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect, useRef, useState } from 'react'
import { type ItemId, type ItemStatus, isActive, PROVIDER_NAMES, type Thread } from '../shared/domain.ts'
import { progressOf } from '../shared/obstacleText.ts'
import { totalOf } from '../shared/rpc/git.ts'
import { branchIn } from '../shared/rpc/worktrees.ts'
import { checkIn } from '../shared/transcript.ts'
import { catalogsAtom, transcriptAtom } from './backend.ts'
import { useCall } from './call.ts'
import { scopeAtom, useChangesAtom } from './changes.ts'
import { Icon, IconButton } from './Icon.tsx'
import { Prose } from './Prose.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { inspectWorktree, removeWorktrees } from './removeWorktrees.ts'
import { resolve } from './settings.ts'
import { comparedAtom } from './startAtoms.ts'
import { ApprovalView, useAside } from './ThreadView.tsx'
import { openedAtom, panelAtom, placeOf, targetAtom, terminalTallAtom } from './ui.ts'
import { useAnswering } from './useAnswering.ts'
import { headAtom, makingAtom } from './worktrees.ts'

/** What a thread changed since its branch began, as one line. */
const DiffTotals = ({ thread, onOpen }: { readonly thread: Thread; readonly onOpen: () => void }) => {
  const atom = useChangesAtom(placeOf(thread.projectId, thread.id), 'branch')
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  // Shown again after every turn. macOS can miss changes while the other folder starts being watched.
  useEffect(() => {
    if (!AsyncResult.isInitial(result)) refresh()
  }, [atom])
  if (!AsyncResult.isSuccess(result) || result.value._tag === 'NoRepository') return null
  const { base, groups } = result.value
  const { files, lines } = totalOf(groups)
  if (files === 0) return <span className="text-muted">{base === null ? 'Nothing to compare with' : 'No changes'}</span>
  return (
    <button type="button" className="flex items-center gap-2 tabular-nums hover:underline" onClick={onOpen}>
      <Icon name="diff" className="text-muted" />
      {files === 1 ? '1 file' : `${files} files`}
      {lines && (
        <>
          <span className="text-good">+{lines.added}</span>
          <span className="text-bad">−{lines.removed}</span>
        </>
      )}
    </button>
  )
}

const STOPPED = { label: 'Check stopped', className: 'text-muted' }
const CHECKS: Record<ItemStatus, typeof STOPPED> = {
  running: { label: 'Checking…', className: 'text-muted' },
  completed: { label: 'Check passed', className: 'text-good' },
  failed: { label: 'Check failed', className: 'text-bad' },
  declined: STOPPED,
  interrupted: STOPPED,
}

const Side = (props: {
  readonly thread: Thread
  readonly busy: boolean
  readonly onOpen: () => void
  readonly onOpenChanges: () => void
  readonly onOpenItem: (id: ItemId) => void
  readonly onKeep: () => void
}) => {
  const { thread } = props
  const { id: threadId, provider, state } = thread
  const call = useCall()
  const result = useAtomValue(transcriptAtom(threadId))
  const catalog = useAtomValue(catalogsAtom(thread.projectId)).get(thread.account)
  const making = useAtomValue(makingAtom(threadId))
  const head = useAtomValue(headAtom(thread.worktree?.path ?? null))
  const transcript = AsyncResult.isSuccess(result) ? result.value : null
  const section = useRef<HTMLElement>(null)
  useAnswering(threadId, transcript !== null, section)
  const agent = PROVIDER_NAMES[provider]
  const model =
    catalog && AsyncResult.isSuccess(catalog) ? resolve(catalog.value, thread.settings, provider).model?.name : null
  const items = transcript?.items ?? []
  const last = items.findLastIndex(({ content }) => content._tag === 'AgentMessage' || content._tag === 'Proposal')
  const { asking, card: aside } = useAside(thread, transcript, (message) =>
    call((client) => client('SendTurn', { threadId, message, when: 'now' })),
  )
  const said = asking.some((item) => item === items[last]) ? undefined : items[last]?.content
  /** Why it got no further: its turn failed, or its worktree could not be made. */
  const failure = items.findLast(({ content, status }) => content._tag === 'Notice' && status === 'failed')
  const check = isActive(state) || making ? null : checkIn(items)
  const status = making
    ? `${making.step}…`
    : state._tag === 'Starting' || state._tag === 'Running'
      ? progressOf(provider, state)
      : null
  return (
    <section
      ref={section}
      aria-label={agent}
      className="flex min-w-0 flex-1 flex-col not-first:border-l not-first:border-line"
    >
      <div className="flex items-center gap-2 border-b border-line px-5 py-2">
        <ProviderIcon provider={provider} />
        <h2 className="shrink-0 font-semibold">{model ?? agent}</h2>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{branchIn(head)}</span>
        <IconButton icon="expand" label={`Open the chat with ${agent}`} onClick={props.onOpen} />
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {(said?._tag === 'AgentMessage' || said?._tag === 'Proposal') && <Prose keepsLines text={said.text} />}
        {!isActive(state) && failure?.content._tag === 'Notice' && items.indexOf(failure) > last && (
          <p className="whitespace-pre-wrap text-bad">{failure.content.text}</p>
        )}
        {transcript?.approvals.map((approval) => (
          <ApprovalView
            key={approval.id}
            threadId={threadId}
            approval={approval}
            onAnswer={(answer) => call((client) => client('Respond', { threadId, approvalId: approval.id, answer }))}
          />
        ))}
        {aside}
        {status && (
          <p role="status" className="text-muted">
            {status}
          </p>
        )}
      </div>
      <div className="flex min-h-13 flex-wrap items-center gap-2 border-t border-line px-5 py-2 text-xs">
        {!isActive(state) && !making && <DiffTotals thread={thread} onOpen={props.onOpenChanges} />}
        {check && (
          <button
            type="button"
            className={`hover:underline ${CHECKS[check.status].className}`}
            title={check.content.command}
            onClick={() => props.onOpenItem(check.id)}
          >
            {CHECKS[check.status].label}
          </button>
        )}
        <button
          type="button"
          aria-label={`Keep ${agent}’s`}
          disabled={props.busy}
          className="ml-auto rounded-lg border border-line px-3 py-1.5 hover:bg-panel disabled:opacity-40"
          title="Archives the other chat"
          onClick={props.onKeep}
        >
          Keep this one
        </button>
      </div>
    </section>
  )
}

/** What two agents made of the same message, side by side. */
export const CompareView = (props: {
  readonly sides: readonly [Thread, Thread]
  readonly threads: ReadonlyArray<Thread>
}) => {
  const { sides, threads } = props
  const registry = useContext(RegistryContext)
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const setCompared = useAtomSet(comparedAtom)
  const setPanel = useAtomSet(panelAtom)
  const setScope = useAtomSet(scopeAtom)
  const setTarget = useAtomSet(targetAtom)
  const [busy, setBusy] = useState(false)
  const show = ({ id }: Thread) => {
    setCompared(null)
    open(id)
    // Left that way, it would hide what was asked for.
    registry.set(terminalTallAtom, false)
  }
  const keep = async (kept: Thread, other: Thread) => {
    const { projectId, worktree } = other
    setBusy(true)
    const done = await call((client) => client('KeepThread', { threadId: kept.id }))
    setBusy(false)
    if (!done) return
    show(kept)
    if (worktree === null) return
    await call((client) =>
      Effect.gen(function* () {
        const listed = (yield* client('ListWorktrees', { projectId })).find(({ path }) => path === worktree.path)
        if (!listed || listed.gone || listed.fixed !== null) return
        const state = yield* inspectWorktree(client, projectId, listed.path)
        const chats = threads.filter((it) => it.worktree?.path === listed.path).map(({ id }) => id)
        const problems = yield* removeWorktrees(client, registry, projectId, [{ worktree: listed, state, chats }])
        if (problems && problems.length > 0) return yield* Effect.fail({ message: problems.join('\n') })
      }),
    )
  }
  const [one, other] = sides
  return (
    <>
      <header className="drag flex h-11 shrink-0 items-center gap-2 border-b border-line px-5">
        <Icon name="columns" className="text-muted" />
        <h1 className="truncate font-semibold">{one.title}</h1>
        <PanelButtons />
      </header>
      <div className="flex min-h-0 flex-1">
        {(
          [
            [one, other],
            [other, one],
          ] as const
        ).map(([thread, rival]) => (
          <Side
            key={thread.id}
            thread={thread}
            busy={busy}
            onOpen={() => show(thread)}
            onOpenChanges={() => {
              setScope('branch')
              setPanel('changes')
              show(thread)
            }}
            onOpenItem={(itemId) => {
              setTarget({ threadId: thread.id, itemId })
              show(thread)
            }}
            onKeep={() => void keep(thread, rival)}
          />
        ))}
      </div>
    </>
  )
}
