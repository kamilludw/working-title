import { RegistryContext, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect, useRef, useState } from 'react'
import { type ItemId, type ItemStatus, isActive, type Thread } from '../shared/domain.ts'
import { progressOf } from '../shared/obstacleText.ts'
import { totalOf } from '../shared/rpc/git.ts'
import { branchIn } from '../shared/rpc/worktrees.ts'
import { beginsTurn, checkIn } from '../shared/transcript.ts'
import { AgentText, FindingsCard } from './AgentText.tsx'
import { transcriptAtom } from './backend.ts'
import { useCall } from './call.ts'
import { scopeAtom, useChangesAtom } from './changes.ts'
import { Icon, IconButton } from './Icon.tsx'
import { Prose } from './Prose.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { offerRemoval } from './removeWorktrees.ts'
import { useSeeSetAside } from './SetAside.tsx'
import { comparedAtom, mainOfAtom, sideNamesAtom } from './startAtoms.ts'
import { ApprovalView, useAside } from './ThreadView.tsx'
import { openedAtom, panelAtom, placeOf, targetAtom, terminalTallAtom } from './ui.ts'
import { useAnswering } from './useAnswering.ts'
import { MERGES, useMerge } from './useMerge.ts'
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
  readonly name: string
  readonly busy: boolean
  readonly onOpen: () => void
  readonly onOpenChanges: () => void
  readonly onOpenItem: (id: ItemId) => void
  readonly onKeep: () => void
  readonly onMerge: () => void
}) => {
  const { name, thread } = props
  const { id: threadId, provider, state } = thread
  const call = useCall()
  const result = useAtomValue(transcriptAtom(threadId))
  const main = useAtomValue(mainOfAtom(threadId))
  const making = useAtomValue(makingAtom(threadId))
  const head = useAtomValue(headAtom(thread.worktree?.path ?? null))
  const transcript = AsyncResult.isSuccess(result) ? result.value : null
  const section = useRef<HTMLElement>(null)
  useAnswering(threadId, transcript !== null, section)
  const items = transcript?.items ?? []
  const last = items.findLastIndex(({ content }) => content._tag === 'AgentMessage' || content._tag === 'Proposal')
  const { asking, card: aside } = useAside(thread, transcript, (message) =>
    call((client) => client('SendTurn', { threadId, message, when: 'now' })),
  )
  const said = asking.some((item) => item === items[last]) ? undefined : items[last]
  const found = items.slice(items.findLastIndex(beginsTurn) + 1).findLast(({ content }) => content._tag === 'Findings')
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
      aria-label={name}
      className="flex min-w-80 flex-1 flex-col not-first:border-l not-first:border-line"
    >
      <div className="flex items-center gap-2 border-b border-line px-5 py-2">
        <ProviderIcon provider={provider} />
        <h2 className="max-w-3/4 shrink-0 truncate font-semibold">{name}</h2>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{branchIn(head)}</span>
        <IconButton icon="expand" label={`Open the chat with ${name}`} onClick={props.onOpen} />
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {said?.content._tag === 'AgentMessage' && (
          <AgentText threadId={threadId} itemId={said.id} status={said.status} text={said.content.text} />
        )}
        {found?.content._tag === 'Findings' && (
          <FindingsCard threadId={threadId} itemId={found.id} findings={found.content.findings} />
        )}
        {said?.content._tag === 'Proposal' && <Prose keepsLines text={said.content.text} />}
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
          aria-label={main ? `Merge ${name}’s into ${main.title}` : `Keep ${name}’s`}
          disabled={props.busy || (main !== null && (isActive(state) || isActive(main.state)))}
          className="ml-auto max-w-56 truncate rounded-lg border border-line px-3 py-1.5 hover:bg-panel disabled:opacity-40"
          title={main ? MERGES : 'Archives the others'}
          onClick={main ? props.onMerge : props.onKeep}
        >
          {main ? `Merge into ${main.title}` : 'Keep this one'}
        </button>
      </div>
    </section>
  )
}

/** What several models made of the same message, side by side. */
export const CompareView = (props: { readonly sides: ReadonlyArray<Thread> }) => {
  const { sides } = props
  const [first] = sides
  const registry = useContext(RegistryContext)
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const setCompared = useAtomSet(comparedAtom)
  const setPanel = useAtomSet(panelAtom)
  const setScope = useAtomSet(scopeAtom)
  const setTarget = useAtomSet(targetAtom)
  const [busy, setBusy] = useState(false)
  const { busy: merging, merge } = useMerge()
  const seeSetAside = useSeeSetAside()
  const show = ({ id }: Thread) => {
    setCompared(null)
    open(id)
    // Left that way, it would hide what was asked for.
    registry.set(terminalTallAtom, false)
  }
  const names = useAtomValue(sideNamesAtom(first?.id ?? null))
  const keep = async (kept: Thread) => {
    const others = sides.filter((side) => side !== kept)
    for (const { id } of others) if (!(await seeSetAside(id, 'Archive'))) return
    setBusy(true)
    const done = await call((client) => client('KeepThread', { threadId: kept.id }))
    setBusy(false)
    if (!done) return
    show(kept)
    await call((client) => offerRemoval(client, registry, others))
  }
  return (
    <>
      <header className="drag flex h-11 shrink-0 items-center gap-2 border-b border-line px-5">
        <Icon name="columns" className="text-muted" />
        <h1 className="truncate font-semibold">{first?.title}</h1>
        <PanelButtons />
      </header>
      <div className="flex min-h-0 flex-1 overflow-x-auto">
        {sides.map((thread) => (
          <Side
            key={thread.id}
            name={names.get(thread.id) ?? ''}
            thread={thread}
            busy={busy || merging}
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
            onKeep={() => void keep(thread)}
            onMerge={() => void merge(thread)}
          />
        ))}
      </div>
    </>
  )
}
