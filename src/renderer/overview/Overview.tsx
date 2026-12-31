import { RegistryContext, useAtom, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause, Effect, Exit, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  type Account,
  type Approval,
  accountLabel,
  type Item,
  type Obstacle,
  type Place,
  type Project,
  type Provider,
  type Thread,
  type ThreadId,
} from '../../shared/domain.ts'
import { continuesAt, GO_ON, resumesAt, stoppedBy } from '../../shared/limits.ts'
import { momentOf } from '../../shared/obstacleText.ts'
import type { BranchPullRequest } from '../../shared/rpc/overview.ts'
import { branchIn, lastBranch } from '../../shared/rpc/worktrees.ts'
import { age, dateOf } from '../ages.ts'
import { isFocusFree } from '../areas.ts'
import { type Call, expectingAtom } from '../backend.ts'
import { useKept } from '../Care.tsx'
import { useCall } from '../call.ts'
import { canFork, canMarkUnread, finishing } from '../chats.ts'
import { useAppCommands } from '../commands.ts'
import { aboutFinishing, useFinishChat } from '../FinishChat.tsx'
import { PlaceContext, ShortPaths } from '../files/FileLink.tsx'
import { folderAtom } from '../files/state.ts'
import { Icon, IconButton } from '../Icon.tsx'
import { nowAtom } from '../now.ts'
import { GoOnButton } from '../ObstacleCard.tsx'
import { once } from '../once.ts'
import { ProviderIcon } from '../ProviderIcon.tsx'
import { chosenPullRequestAtom } from '../pullRequestAtoms.ts'
import { aboutPullRequest, allGoodFor, CHECKS, REVIEWS } from '../pullRequests.ts'
import { ApprovalView, AsideCard } from '../ThreadView.tsx'
import { TicketLink } from '../TicketLink.tsx'
import { placeOf, unsentAtom } from '../ui.ts'
import { useFresh } from '../useFresh.ts'
import { useIsOver } from '../useIsOver.ts'
import { headAtom, makingAtom } from '../worktrees.ts'
import { cutOffIn, type Group, lineOf, queuedIn, startOf, togetherIn } from './groups.ts'
import {
  branchesAtom,
  branchPullRequestsAtom,
  diffTotalsAtom,
  folderOf,
  markedAtom,
  overviewAtom,
  topAtom,
  visitAtom,
} from './state.ts'

const NONE: ReadonlyArray<BranchPullRequest> = []

/** The pull requests of all branches, for as long as the page is visible. */
const usePullRequests = () => {
  const [result, refresh] = useFresh(branchPullRequestsAtom, allGoodFor)
  const branches = useAtomValue(branchesAtom)
  const answer = Option.getOrNull(AsyncResult.value(result))
  useEffect(() => {
    // One question at a time. After a failure `useFresh` decides when to try again.
    if (result.waiting || !AsyncResult.isSuccess(result) || document.visibilityState !== 'visible') return
    const asked = new Set(result.value.branches)
    if (branches.split('\n').some((branch) => branch !== '' && !asked.has(branch))) refresh()
  }, [branches, result])
  const problem = AsyncResult.isFailure(result) ? (Cause.squash(result.cause) as Error).message : answer?.problems[0]
  return { found: answer?.found ?? NONE, problem }
}

/** Whether it is on screen, and not only on the way past it. */
const useOnScreen = () => {
  const ref = useRef<HTMLLIElement>(null)
  const [onScreen, setOnScreen] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(timer)
      timer = setTimeout(setOnScreen, 150, entry?.isIntersecting ?? false)
    })
    if (ref.current) observer.observe(ref.current)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [])
  return [ref, onScreen] as const
}

/** `state` is anything that says when the files may have changed. */
const Totals = (props: { readonly place: Place; readonly working: boolean; readonly state: string }) => {
  const atom = diffTotalsAtom(props.place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  useEffect(() => {
    // It may be from before, when it was last on screen. Also one that is still being counted.
    refresh()
    if (!props.working) return
    const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), 30_000)
    return () => clearInterval(timer)
  }, [atom, props.working, props.state])
  const totals = Option.getOrNull(AsyncResult.value(result))
  if (!totals?.files) return null
  const { files, lines } = totals
  return (
    <span
      className="flex shrink-0 gap-1.5 text-muted tabular-nums @max-[700px]/chat:hidden"
      title="Changes in its folder"
    >
      {files} {files === 1 ? 'file' : 'files'}
      {lines && (
        <>
          <span className="text-good">+{lines.added}</span>
          <span className="text-bad">−{lines.removed}</span>
        </>
      )}
    </span>
  )
}

const CONFLICTS = { icon: 'close', className: 'text-bad', name: 'conflicts' } as const

const PullRequestButton = (props: {
  readonly pullRequest: BranchPullRequest
  /** Finish is next to it. */
  readonly canFinish: boolean
  readonly tabIndex: number
  readonly onClick: () => void
}) => {
  const { checks, number, review, state, title } = props.pullRequest
  const conflicts = props.pullRequest.conflicts === 'yes' ? CONFLICTS : null
  const isOpen = state === 'open' || state === 'draft'
  const checked = isOpen ? checks && CHECKS[checks] : null
  const look = conflicts ?? checked
  const reviewed = isOpen ? review && REVIEWS[review] : null
  const word = conflicts ?? reviewed
  const about = aboutPullRequest(props.pullRequest)
  return (
    <button
      type="button"
      tabIndex={props.tabIndex}
      title={conflicts ? `${title}\nConflicts` : title}
      aria-label={`Pull request ${number}${about && `, ${about}`}`}
      className="flex shrink-0 items-center gap-1 rounded text-muted hover:text-text"
      onClick={props.onClick}
    >
      <Icon name={look?.icon ?? 'pullRequest'} className={look?.className ?? ''} />
      <span className="tabular-nums">#{number}</span>
      {state !== 'open' && <span className={props.canFinish ? '@max-[700px]/chat:hidden' : ''}>{state}</span>}
      {/* A small window has no room for more than the chat's title. */}
      {word && <span className={`@max-[700px]/chat:hidden ${word.className}`}>{word.name}</span>}
    </button>
  )
}

const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 hover:bg-line'

type Action = 'open' | 'openPullRequest' | 'pin' | 'archive' | 'finish' | 'menu' | 'mark'

/** Only what it shows, so that one chat that goes on doesn't draw all of them again. */
const Row = memo(
  (props: {
    readonly id: ThreadId
    readonly title: string
    readonly provider: Provider
    readonly project: string
    readonly place: Place
    readonly oldBranch: string | undefined
    readonly pinned: boolean
    readonly unread: boolean
    readonly working: boolean
    readonly state: string
    readonly line: string
    readonly queued: string | null
    readonly failed: boolean
    readonly time: string
    readonly since: number | null
    readonly marked: boolean
    readonly pullRequests: ReadonlyArray<BranchPullRequest>
    /** What finishing it would do. Null while it can't be. */
    readonly finishing: string | null
    readonly isFinishing: boolean
    readonly act: (id: ThreadId, action: Action) => void
    readonly goOn: ReactNode
    readonly children?: ReactNode
  }) => {
    const { act, id, pinned, place, title } = props
    const [ref, onScreen] = useOnScreen()
    const head = useAtomValue(headAtom(useAtomValue(folderAtom(place))))
    const making = useAtomValue(makingAtom(id))
    const branch = making?.branch ?? branchIn(head)
    const pullRequest = props.pullRequests.find((it) => it.branch === branch && it.projectId === place.projectId)
    const unsent = useAtomValue(unsentAtom(id))
    const isQuiet = props.state === 'Idle' && !props.unread && !props.failed
    const own = props.queued ?? (unsent === null ? null : `Unsent: ${unsent}`)
    const line = making ? `${making.step}…` : (isQuiet && own) || props.line
    // One stop for Tab per page, not three for each chat.
    const tabIndex = props.marked ? 0 : -1
    const where = branch === null ? props.project : `${props.project} · ${branch}`
    const finishing = pullRequest?.state === 'merged' && !making && head?._tag === 'Branch' ? props.finishing : null
    useAppCommands(
      props.marked && finishing !== null && !props.isFinishing
        ? [{ id: 'finish', title: `Finish “${title}”`, run: () => act(id, 'finish') }]
        : [],
    )
    return (
      <li ref={ref} data-chat={id} className="rounded hover:bg-panel focus-within:bg-panel">
        <div className="@container/chat flex flex-wrap items-center gap-x-3 pr-1 text-xs">
          <button
            type="button"
            data-open
            tabIndex={tabIndex}
            className="min-w-0 flex-1 rounded py-1.5 pl-2 text-left"
            onFocus={() => act(id, 'mark')}
            onClick={() => act(id, 'open')}
            onContextMenu={(event) => {
              event.preventDefault()
              act(id, 'menu')
            }}
          >
            <span className="flex items-center gap-2">
              <ProviderIcon provider={props.provider} />
              <span className={`truncate text-sm ${props.unread ? 'font-semibold' : ''}`} title={`${title}\n${where}`}>
                {title}
              </span>
              <span className="min-w-12 flex-1 truncate text-muted @max-[700px]/chat:min-w-0">{where}</span>
            </span>
            {line !== '' && (
              <span className={`block truncate pl-5.5 ${props.failed ? 'text-bad' : 'text-muted'}`} title={line}>
                <ShortPaths>{line}</ShortPaths>
              </span>
            )}
          </button>
          <TicketLink
            projectId={place.projectId}
            texts={[branch ?? lastBranch(head, props.oldBranch), title]}
            tabIndex={tabIndex}
          />
          {onScreen && !making && <Totals place={place} working={props.working} state={props.state} />}
          {pullRequest && (
            <PullRequestButton
              pullRequest={pullRequest}
              canFinish={finishing !== null}
              tabIndex={tabIndex}
              onClick={() => act(id, 'openPullRequest')}
            />
          )}
          {props.goOn}
          {finishing !== null && (
            <button
              type="button"
              tabIndex={tabIndex}
              aria-label={`Finish ${title}`}
              title={finishing}
              // A disabled one would lose the focus to a question that is then cancelled.
              aria-disabled={props.isFinishing}
              className={`${BUTTON} aria-disabled:opacity-50`}
              onClick={once(() => act(id, 'finish'))}
            >
              Finish
            </button>
          )}
          <time
            className="w-12 shrink-0 text-right text-muted tabular-nums"
            title={props.since === null ? undefined : dateOf(props.since)}
          >
            {props.time}
          </time>
          <div className="flex shrink-0">
            <IconButton
              icon="pin"
              label={pinned ? `Unpin ${title}` : `Pin ${title}`}
              title="P"
              filled={pinned}
              tabIndex={tabIndex}
              onClick={() => act(id, 'pin')}
            />
            <IconButton
              icon="archive"
              label={`Archive ${title}`}
              title="⌘⌫"
              tabIndex={tabIndex}
              onClick={once(() => act(id, 'archive'))}
            />
          </div>
        </div>
        {props.children}
      </li>
    )
  },
)

/** What the agent wants to know or do. */
const Waiting = (props: {
  readonly threadId: ThreadId
  readonly place: Place
  readonly approvals: ReadonlyArray<Approval>
  readonly asking: ReadonlyArray<Item>
  readonly onAnswered: () => void
}) => {
  const { approvals, asking, threadId } = props
  const call = useCall()
  const answer = async (request: Call) => {
    const done = await call(request)
    if (done) props.onAnswered()
    return done
  }
  return (
    <PlaceContext value={props.place}>
      <div className="space-y-2 pt-1 pr-2 pb-2 pl-7.5">
        {approvals.map((approval) => (
          <ApprovalView
            key={approval.id}
            threadId={threadId}
            approval={approval}
            onAnswer={(given) =>
              answer((client) => client('Respond', { threadId, approvalId: approval.id, answer: given }))
            }
          />
        ))}
        {asking.length > 0 && (
          <AsideCard
            threadId={threadId}
            asking={asking}
            onSend={(message) => answer((client) => client('SendTurn', { threadId, message, when: 'now' }))}
          />
        )}
      </div>
    </PlaceContext>
  )
}

const goOnWith =
  (thread: Thread, obstacle: Obstacle | null): Call =>
  (client) => {
    const { id: threadId } = thread
    if (obstacle?._tag === 'CutOff' && obstacle.unsent) return client('SendAgain', { threadId })
    if (resumesAt(thread) !== undefined) return client('SendQueued', { threadId })
    return client('SendTurn', { threadId, message: GO_ON, when: 'afterTurn' })
  }

/** For another account, or to read why, there is the chat. */
const GoOn = (props: {
  readonly thread: Thread
  readonly obstacle: Obstacle
  readonly tabIndex: number
  readonly onGone: () => void
}) => {
  const { obstacle, thread } = props
  const { id: threadId } = thread
  const call = useCall()
  const ask = async (request: Call) => {
    if (await call(request)) props.onGone()
  }
  return (
    // Below the row sooner than the rest gives way, as it is the widest and the title needs the room.
    <div className="flex empty:hidden @max-[850px]/chat:order-last @max-[850px]/chat:w-full @max-[850px]/chat:pt-1 @max-[850px]/chat:pb-2 @max-[850px]/chat:pl-7.5">
      <GoOnButton
        inRow={{ className: BUTTON, tabIndex: props.tabIndex }}
        obstacle={obstacle}
        thread={thread}
        onGoOn={() => void ask(goOnWith(thread, obstacle))}
        onWait={() => void ask((client) => client('ContinueAfterLimit', { threadId }))}
        onStay={() => {
          const [next] = thread.queue
          if (next) void ask((client) => client('UnqueueMessage', { threadId, id: next.id }))
        }}
      />
    </div>
  )
}

/** What the button of each of them does. */
const GoOnTogether = (props: {
  readonly threads: ReadonlyArray<Thread>
  readonly label: string
  readonly requestOf: (thread: Thread) => Call
  readonly onGone: () => void
}) => {
  const { label, requestOf, threads } = props
  const call = useCall()
  const [isBusy, setBusy] = useState(false)
  const goOn = async () => {
    if (isBusy) return
    setBusy(true)
    const isDone = await call((client) =>
      // One that can't doesn't keep the others from it.
      Effect.forEach(threads, (thread) => Effect.exit(requestOf(thread)(client))).pipe(
        Effect.flatMap((all) => all.find(Exit.isFailure) ?? Effect.void),
      ),
    )
    setBusy(false)
    if (isDone) props.onGone()
  }
  return (
    <button
      type="button"
      title={threads.map(({ title }) => title).join('\n')}
      aria-disabled={isBusy}
      className={`${BUTTON} aria-disabled:opacity-50`}
      // As with Archive: the button of another limit may take its place.
      onClick={once(goOn)}
    >
      {label}
    </button>
  )
}

const ContinueTogether = (props: {
  readonly threads: ReadonlyArray<Thread>
  readonly accounts: ReadonlyArray<Account>
  readonly resetsAt: number
  readonly onGone: () => void
}) => {
  const { accounts, onGone, resetsAt, threads } = props
  const account = accounts.find(({ id }) => id === threads[0]?.account)
  const at = continuesAt(resetsAt)
  const isOver = useIsOver(at)
  const on = account ? ` on ${accountLabel(account, accounts)}` : ''
  return (
    <GoOnTogether
      threads={threads}
      label={`Continue ${threads.length}${on}${isOver ? '' : ` at ${momentOf(at)}`}`}
      requestOf={({ id: threadId }) =>
        (client) =>
          isOver
            ? client('SendTurn', { threadId, message: GO_ON, when: 'afterTurn' })
            : client('ContinueAfterLimit', { threadId })
        }
      onGone={onGone}
    />
  )
}

/** All chats of all projects, by what the user has to do. */
export const Overview = (props: {
  readonly projects: ReadonlyArray<Project>
  readonly accounts: ReadonlyArray<Account>
  readonly onOpen: (id: ThreadId, panel?: 'pullRequest') => void
  readonly onPin: (id: ThreadId, on: boolean) => void
  readonly onMarkUnread: (id: ThreadId) => void
  /** Whether it went on. */
  readonly onArchive: (id: ThreadId, on: boolean) => Promise<boolean>
  readonly onExport: (id: ThreadId) => void
  readonly onFollowUp: (id: ThreadId) => void
  readonly onFork: (id: ThreadId) => void
}) => {
  const groups = useAtomValue(overviewAtom)
  const expecting = useAtomValue(expectingAtom)
  const { found, problem } = usePullRequests()
  const now = useAtomValue(nowAtom)
  const registry = useContext(RegistryContext)
  const page = useRef<HTMLDivElement>(null)
  const setAtTop = useAtomSet(topAtom)
  const isLoaded = groups !== null
  useEffect(() => {
    setAtTop(isLoaded && page.current?.scrollTop === 0)
    return () => setAtTop(false)
  }, [isLoaded])
  const chats = groups?.flatMap((group) => group.chats) ?? []
  const keptOf = useKept()
  const cutOff = cutOffIn(chats, (id) => keptOf(id) !== null)
  const [marked, setMarked] = useAtom(markedAtom)
  const isIn = (id: ThreadId | null) => chats.some(({ thread }) => thread.id === id)
  const current = isIn(marked) ? marked : (chats[0]?.thread.id ?? null)

  /** The chat that has yet to get the focus. Its row can go to another group, or be there only later. */
  const awaited = useRef<ThreadId | 'any' | null>('any')
  const rowOf = (id: ThreadId | null) =>
    [...(page.current?.querySelectorAll<HTMLElement>('[data-chat]') ?? [])]
      .find(({ dataset }) => dataset.chat === id)
      ?.querySelector<HTMLElement>('[data-open]')
  const hasStarted = useRef(false)
  useEffect(() => () => registry.update(visitAtom, (visit) => ({ ...visit, leftAt: Date.now() })), [])
  useLayoutEffect(() => {
    if (groups && !hasStarted.current) {
      hasStarted.current = true
      const start = startOf(groups, marked, registry.get(visitAtom))
      // Then this runs again.
      if (start !== marked) return setMarked(start)
    }
    const { activeElement } = document
    // The user has already moved on, say to the sidebar. What goes there later isn't for this page.
    if (!isFocusFree() && activeElement?.closest('[data-area]') && !page.current?.contains(activeElement))
      awaited.current = null
    if (awaited.current === null || chats.length === 0 || !isFocusFree()) return
    rowOf(isIn(awaited.current as ThreadId) ? (awaited.current as ThreadId) : current)?.focus()
  })
  const onBlur = () => {
    // Another window doesn't count. Nor does a row that is taken away: that doesn't come here.
    if (document.hasFocus()) awaited.current = null
  }
  const focus = (id: ThreadId) => {
    awaited.current = id
    setMarked(id)
    rowOf(id)?.focus()
  }

  const neighbourOf = (id: ThreadId) => {
    const at = chats.findIndex((chat) => chat.thread.id === id)
    return (chats[at + 1] ?? chats[at - 1])?.thread.id
  }
  const { finish, isBusy: isFinishing } = useFinishChat()
  const step = (by: number) => {
    const at = chats.findIndex(({ thread }) => thread.id === current)
    const next = chats[Math.max(0, Math.min(at + by, chats.length - 1))]
    if (next) focus(next.thread.id)
  }
  const run = async (id: ThreadId, action: Action): Promise<void> => {
    const thread = chats.find((chat) => chat.thread.id === id)?.thread
    if (!thread) return
    // The page itself only goes to the one that is marked.
    if (action !== 'mark' || id !== current) registry.update(visitAtom, (visit) => ({ ...visit, chosen: true }))
    switch (action) {
      case 'mark':
        awaited.current = id
        return setMarked(id)
      case 'open':
        return props.onOpen(id)
      case 'openPullRequest':
        // Not another one that was looked up there.
        registry.set(chosenPullRequestAtom(placeOf(thread.projectId, id)), null)
        return props.onOpen(id, 'pullRequest')
      case 'pin':
        return props.onPin(id, !thread.pinned)
      case 'archive': {
        const next = neighbourOf(id)
        if ((await props.onArchive(id, true)) && next) focus(next)
        return
      }
      case 'finish': {
        const next = neighbourOf(id)
        if (!(await finish(id)) || !next) return
        // It takes a while, and the user may be elsewhere by then.
        if (isFocusFree() || document.activeElement?.closest<HTMLElement>('[data-chat]')?.dataset.chat === id)
          focus(next)
        return
      }
      case 'menu': {
        const chosen = await window.bridge.itemMenu([
          thread.pinned ? 'unpin' : 'pin',
          ...(canMarkUnread(thread) ? (['unread'] as const) : []),
          'followUp',
          ...(canFork(thread) ? (['fork'] as const) : []),
          'archive',
          'export',
        ])
        if (chosen === 'unread') return props.onMarkUnread(id)
        if (chosen === 'followUp') return props.onFollowUp(id)
        if (chosen === 'fork') return props.onFork(id)
        if (chosen === 'export') return props.onExport(id)
        if (chosen === 'archive') return latest.current(id, 'archive')
        if (chosen !== null) return props.onPin(id, chosen === 'pin')
      }
    }
  }
  const latest = useRef(run)
  latest.current = run
  const act = useCallback((id: ThreadId, action: Action) => void latest.current(id, action), [])

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // Not in a question that is being answered.
    if (current === null || !(event.target instanceof HTMLElement) || !('open' in event.target.dataset)) return
    const steps: Readonly<Record<string, number>> = {
      ArrowDown: 1,
      ArrowUp: -1,
      Home: -chats.length,
      End: chats.length,
    }
    const by = steps[event.key]
    const isAlone = !event.metaKey && !event.ctrlKey && !event.altKey
    if (isAlone && by !== undefined) step(by)
    else if (isAlone && event.key === 'p' && !event.repeat) act(current, 'pin')
    else if (event.metaKey && event.key === 'Backspace' && !event.repeat) act(current, 'archive')
    else return
    event.preventDefault()
  }

  const thread = chats.find((chat) => chat.thread.id === current)?.thread
  useAppCommands(
    thread
      ? [
          {
            id: 'pin',
            title: `${thread.pinned ? 'Unpin' : 'Pin'} “${thread.title}”`,
            run: () => act(thread.id, 'pin'),
          },
          ...(canMarkUnread(thread)
            ? [
                {
                  id: 'mark-unread' as const,
                  title: `Mark “${thread.title}” as unread`,
                  run: () => props.onMarkUnread(thread.id),
                },
              ]
            : []),
          {
            id: 'follow-up',
            title: `Follow up in “${thread.title}”…`,
            run: () => props.onFollowUp(thread.id),
          },
          ...(canFork(thread)
            ? [
                {
                  id: 'fork' as const,
                  title: `Fork “${thread.title}” with another model…`,
                  run: () => props.onFork(thread.id),
                },
              ]
            : []),
          { id: 'archive', title: `Archive “${thread.title}”`, run: () => act(thread.id, 'archive') },
          { id: 'export', title: `Export “${thread.title}”`, run: () => props.onExport(thread.id) },
        ]
      : [],
  )

  const row = (chat: Group['chats'][number], { name }: Group) => {
    const { activity, since, thread } = chat
    const { id, projectId, state } = thread
    const place = folderOf(thread)
    const how = finishing(thread, { projects: props.projects, threads: chats.map((chat) => chat.thread) }, expecting)
    const obstacle = name === 'Stopped' ? stoppedBy(thread) : null
    const approvals = state._tag === 'AwaitingApproval' ? (activity?.approvals ?? []) : []
    const asking = name === 'Needs you' ? (activity?.asking ?? []) : []
    return (
      <PlaceContext key={id} value={place}>
        <Row
          id={id}
          title={thread.title}
          provider={thread.provider}
          project={props.projects.find((project) => project.id === projectId)?.name ?? ''}
          place={place}
          oldBranch={thread.worktree?.branch}
          pinned={thread.pinned}
          unread={thread.unread !== null}
          working={name === 'Working'}
          state={state._tag}
          {...lineOf(chat, now)}
          queued={queuedIn(thread)}
          time={since === null ? '' : age(since, now)}
          since={since}
          marked={id === current}
          pullRequests={found}
          finishing={how && aboutFinishing(how)}
          isFinishing={isFinishing}
          act={act}
          goOn={
            obstacle && (
              <GoOn thread={thread} obstacle={obstacle} tabIndex={id === current ? 0 : -1} onGone={() => focus(id)} />
            )
          }
        >
          {approvals.length + asking.length > 0 && (
            <Waiting threadId={id} place={place} approvals={approvals} asking={asking} onAnswered={() => focus(id)} />
          )}
        </Row>
      </PlaceContext>
    )
  }
  return (
    <>
      <header className="drag flex h-11 shrink-0 items-center gap-3 border-b border-line px-5">
        <h1 className="font-semibold">Overview</h1>
        <span className="min-w-0 flex-1 truncate text-right text-xs text-muted" role="status">
          {problem}
        </span>
      </header>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the keys are those of the rows in it. */}
      <div
        ref={page}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3"
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        onScroll={({ currentTarget }) => setAtTop(currentTarget.scrollTop === 0)}
      >
        {groups?.length === 0 && <p className="px-2 text-muted">No chats yet.</p>}
        {groups?.map((group) => (
          <section key={group.name} aria-label={group.name}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 text-xs">
              <h2 className="flex gap-2 text-muted">
                {group.name}
                <span className="tabular-nums">{group.chats.length}</span>
              </h2>
              {group.name === 'Stopped' && cutOff.length > 0 && (
                <GoOnTogether
                  threads={cutOff}
                  label={`Go on with ${cutOff.length}`}
                  requestOf={(thread) => goOnWith(thread, stoppedBy(thread))}
                  onGone={() => cutOff[0] && focus(cutOff[0].id)}
                />
              )}
              {group.name === 'Stopped' &&
                togetherIn(group.chats).map(({ key, resetsAt, threads }) => (
                  <ContinueTogether
                    key={key}
                    threads={threads}
                    resetsAt={resetsAt}
                    accounts={props.accounts}
                    onGone={() => threads[0] && focus(threads[0].id)}
                  />
                ))}
            </div>
            <ul>{group.chats.map((chat) => row(chat, group))}</ul>
          </section>
        ))}
      </div>
    </>
  )
}
