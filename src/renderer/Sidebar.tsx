import { useAtom, useAtomValue } from '@effect/atom-react'
import { type MouseEvent, useEffect, useRef, useState } from 'react'
import {
  type Account,
  askedAt,
  isActive,
  isChecking,
  isResting,
  isRestoring,
  needsModel,
  type Project,
  type ProjectId,
  SCRATCH,
  type Thread,
  type ThreadId,
  type ThreadState,
} from '../shared/domain.ts'
import { waitingIn } from '../shared/limits.ts'
import type { ItemAction } from '../shared/menu.ts'
import { momentOf } from '../shared/obstacleText.ts'
import { branchIn } from '../shared/rpc/worktrees.ts'
import { ticketIn } from '../shared/ticket.ts'
import { canFork, canMarkUnread, needsFilter } from './chats.ts'
import { keysOf } from './commands.ts'
import { Icon, IconButton } from './Icon.tsx'
import { useUndoDelete } from './Leaving.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { RenameInput } from './RenameInput.tsx'
import { SidebarFrame } from './SidebarFrame.tsx'
import { UsageList } from './Usage.tsx'
import { closedProjectsAtom, filterAtom, groupsAtom, openArchivesAtom, unsentAtom } from './ui.ts'
import { WhatsNew } from './WhatsNew.tsx'
import { headAtom, makingAtom } from './worktrees.ts'

interface Status {
  readonly label: string
  readonly className: string
}
const STATUS: Record<ThreadState['_tag'], Status | null> = {
  Idle: null,
  Starting: { label: 'Starting', className: 'bg-muted' },
  Running: { label: 'Working', className: 'bg-accent' },
  AwaitingApproval: { label: 'Needs you', className: 'bg-warn' },
  Failed: { label: 'Failed', className: 'bg-bad' },
}
const RESTORING: Status = { label: 'Putting files back', className: 'bg-muted' }
const CHECKING: Status = { label: 'Checking', className: 'bg-accent' }
const RESTING: Status = { label: 'Goes on soon', className: 'bg-accent' }
const UNREAD: Status = { label: 'Unread', className: 'bg-text' }
const UNSENT: Status = { label: 'Unsent message', className: 'border border-muted' }
const LIMITED: Status = { label: 'Plan limit reached', className: 'bg-muted' }
const BUSY: Status = { label: 'Service was busy', className: 'bg-muted' }
const OFFLINE: Status = { label: 'No connection', className: 'bg-muted' }
const SIGNED_OUT: Status = { label: 'Signed out', className: 'bg-muted' }
const CUT_OFF: Status = { label: 'Cut off', className: 'bg-muted' }
export const statusOf = (thread: Thread): Status | null => {
  const {
    archived,
    queue: [next],
    state,
    unread,
  } = thread
  if (askedAt(state) !== null || needsModel(thread)) return STATUS.AwaitingApproval
  // An agent can wake before that time.
  if (!archived && !isActive(state) && next?.at !== undefined && next.at > Date.now())
    return { label: `Goes on at ${momentOf(next.at)}`, className: 'bg-muted' }
  if (isResting(state)) return RESTING
  if (isChecking(state)) return CHECKING
  if (isRestoring(state)) return RESTORING
  if (state._tag === 'Failed' && state.obstacle?._tag === 'Limit') return LIMITED
  if (state._tag === 'Failed' && state.obstacle?._tag === 'Busy') return BUSY
  if (state._tag === 'Failed' && state.obstacle?._tag === 'Offline') return OFFLINE
  if (state._tag === 'Failed' && state.obstacle?._tag === 'SignedOut') return SIGNED_OUT
  if (state._tag === 'Failed' && state.obstacle?._tag === 'CutOff')
    return unread !== null ? UNREAD : archived ? null : CUT_OFF
  return STATUS[state._tag] ?? (unread === null ? null : UNREAD)
}

/** What a closed project tells about its threads. */
const statusOfAll = (threads: ReadonlyArray<Thread>) => {
  if (threads.some((thread) => askedAt(thread.state) !== null || needsModel(thread))) return STATUS.AwaitingApproval
  return threads.some(({ unread }) => unread !== null) ? UNREAD : null
}

/** A dot that takes its place even when there is nothing to say, so that the sidebar's width doesn't jump. */
const StatusDot = ({ status }: { readonly status: Status | null }) => (
  <span className={`size-2 shrink-0 rounded-full ${status?.className ?? ''}`} title={status?.label}>
    <span className="sr-only">{status?.label}</span>
  </span>
)

/** Apart from its row, which then stays as it is while the user types. */
const ThreadDot = ({ selected, thread }: { readonly thread: Thread; readonly selected: boolean }) => {
  const unsent = useAtomValue(unsentAtom(thread.id))
  const making = useAtomValue(makingAtom(thread.id))
  const { length } = making ? [] : waitingIn(thread)
  const label = length === 1 ? 'A message waits for you' : `${length} messages wait for you`
  const own = length > 0 ? { ...UNSENT, label } : unsent === null ? null : UNSENT
  return <StatusDot status={statusOf(thread) ?? (selected ? null : own)} />
}

const DeleteButton = (props: { readonly name: string; readonly onClick: (event: MouseEvent<HTMLElement>) => void }) => (
  <IconButton icon="trash" label={`Delete ${props.name}`} onClick={props.onClick} />
)

const RenameButton = (props: { readonly name: string; readonly onClick: () => void }) => (
  <IconButton
    icon="pencil"
    label={`Rename ${props.name}`}
    // Taking the focus from an open field would save and close it, and the click open it again.
    onMouseDown={(event) => event.preventDefault()}
    onClick={props.onClick}
  />
)

/** Whether the name is being edited, which the right-click menu and the rename button start. */
const useRename = (
  save: (name: string) => void,
  others: Partial<Record<Exclude<ItemAction, 'rename'>, () => void>> = {},
) => {
  const [renaming, setRenaming] = useState(false)
  return {
    renaming,
    onStart: () => setRenaming(true),
    onContextMenu: async (event: MouseEvent) => {
      event.preventDefault()
      const actions = Object.keys(others) as ReadonlyArray<keyof typeof others>
      const chosen = await window.bridge.itemMenu(['rename', ...actions])
      if (chosen === 'rename') setRenaming(true)
      else if (chosen !== null) others[chosen]?.()
    },
    onDone: (name: string | null) => {
      setRenaming(false)
      if (name !== null) save(name)
    },
  }
}

/** A thread's title. In a worktree also its ticket or branch, but only where the row has room to spare. */
const Title = ({ thread: { title, unread, worktree } }: { readonly thread: Thread }) => {
  const weight = unread === null ? '' : 'font-semibold'
  const head = useAtomValue(headAtom(worktree?.path ?? null))
  const branch = branchIn(head)
  return (
    <span className="relative min-w-0 flex-1" title={branch === null ? title : `${title}\n${branch}`}>
      <span data-text={title} className={`steady block truncate ${weight}`}>
        {title}
      </span>
      {branch !== null && (
        // Over the title, so that it doesn't count for the sidebar's width. Without room beside the title, whose place
        // an invisible copy keeps, the label wraps to a second line, and that is cut off.
        <span
          aria-hidden
          data-title={title}
          className={`${weight} pointer-events-none absolute inset-0 flex flex-wrap items-baseline justify-between gap-x-2 overflow-hidden before:invisible before:max-w-full before:truncate before:content-[attr(data-title)]`}
        >
          <span className="text-xs leading-[inherit] font-normal whitespace-nowrap text-muted">
            {ticketIn(branch) ?? branch}
          </span>
        </span>
      )}
    </span>
  )
}

const ThreadRow = (props: {
  readonly thread: Thread
  readonly selected: boolean
  readonly onSelect: () => void
  readonly onRename: (title: string) => void
  readonly onPin: (on: boolean) => void
  readonly onMarkUnread: () => void
  readonly onArchive: (on: boolean) => void
  readonly onExport: () => void
  readonly onFollowUp: () => void
  readonly onFork: () => void
  readonly onDelete: () => void
}) => {
  const { onArchive, onPin, thread } = props
  const select = useRef<HTMLButtonElement>(null)
  const { renaming, onContextMenu, onDone, onStart } = useRename(
    props.onRename,
    thread.archived
      ? {
          unarchive: () => onArchive(false),
          followUp: props.onFollowUp,
          ...(canFork(thread) && { fork: props.onFork }),
          export: props.onExport,
        }
      : {
          ...(thread.pinned ? { unpin: () => onPin(false) } : { pin: () => onPin(true) }),
          ...(canMarkUnread(thread) && { unread: props.onMarkUnread }),
          followUp: props.onFollowUp,
          ...(canFork(thread) && { fork: props.onFork }),
          archive: () => onArchive(true),
          export: props.onExport,
        },
  )
  return (
    <li
      data-row
      data-selected={props.selected}
      className="flex items-center rounded hover:bg-line/60 data-[selected=true]:bg-line"
    >
      <div className="relative flex min-w-0 flex-1">
        <button
          ref={select}
          type="button"
          data-main
          aria-current={props.selected}
          // Keeps its place while renaming, so that the sidebar's width stays the same.
          className={`flex w-full items-center gap-2 rounded py-1 pl-2 text-left ${renaming ? 'invisible' : ''}`}
          onClick={props.onSelect}
          onContextMenu={onContextMenu}
        >
          <ProviderIcon provider={thread.provider} />
          <Title thread={thread} />
          <ThreadDot thread={thread} selected={props.selected} />
        </button>
        {renaming && (
          <div className="absolute inset-0 flex items-center gap-2 pl-2">
            <ProviderIcon provider={thread.provider} />
            <RenameInput name={thread.title} focusAfter={select} savesOnLeaving onDone={onDone} />
          </div>
        )}
      </div>
      {thread.archived ? (
        <IconButton icon="unarchive" label={`Bring back ${thread.title}`} onClick={() => onArchive(false)} />
      ) : (
        <IconButton
          icon="pin"
          label={thread.pinned ? `Unpin ${thread.title}` : `Pin ${thread.title}`}
          filled={thread.pinned}
          onClick={() => onPin(!thread.pinned)}
        />
      )}
      <RenameButton name={thread.title} onClick={onStart} />
      <DeleteButton name={thread.title} onClick={props.onDelete} />
    </li>
  )
}

const ProjectHeader = (props: {
  readonly project: Project
  readonly open: boolean
  readonly status: Status | null
  readonly selected: boolean
  readonly onSelect: () => void
  readonly onToggle: () => void
  readonly onCreateThread: () => void
  readonly onOpenFolder: () => void
  readonly onRename: (name: string) => void
  readonly onDelete: (event: MouseEvent<HTMLElement>) => void
}) => {
  const { open, project } = props
  const select = useRef<HTMLButtonElement>(null)
  const { renaming, onContextMenu, onDone, onStart } = useRename(props.onRename)
  const isOwn = project.id !== SCRATCH
  return (
    <header
      data-row
      data-selected={props.selected}
      className="flex items-center rounded hover:bg-line/60 data-[selected=true]:bg-line"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Chats of ${project.name}`}
        className="shrink-0 rounded py-1.5 pl-2 text-muted hover:text-text"
        onClick={props.onToggle}
      >
        <Icon name="chevron" className={`transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      <h2 className="relative flex min-w-0 flex-1 font-semibold" title={project.path}>
        <button
          ref={select}
          type="button"
          data-main
          aria-current={props.selected}
          className={`flex w-full items-center gap-2 rounded px-2 text-left ${renaming ? 'invisible' : ''}`}
          onClick={props.onSelect}
          onContextMenu={isOwn ? onContextMenu : undefined}
        >
          <span className="flex-1 truncate">{project.name}</span>
          <StatusDot status={props.status} />
        </button>
        {renaming && (
          <div className="absolute inset-0 flex">
            <RenameInput name={project.name} focusAfter={select} savesOnLeaving onDone={onDone} />
          </div>
        )}
      </h2>
      <IconButton
        icon="plus"
        label={`New chat in ${project.name}`}
        title="New chat"
        data-otherwise
        onClick={props.onCreateThread}
      />
      <IconButton
        icon="folder"
        label={`Open the folder of ${project.name}`}
        title="Open the folder"
        onClick={props.onOpenFolder}
      />
      {isOwn && (
        <>
          <RenameButton name={project.name} onClick={onStart} />
          <DeleteButton name={project.name} onClick={props.onDelete} />
        </>
      )}
    </header>
  )
}

/** Changes whether `id` is one of them. */
const withOr = (ids: ReadonlyArray<ProjectId>, id: ProjectId, on: boolean) => [
  ...ids.filter((other) => other !== id),
  ...(on ? [id] : []),
]

export const Sidebar = (props: {
  readonly accounts: ReadonlyArray<Account>
  readonly threads: ReadonlyArray<Thread>
  readonly selected: ThreadId | ProjectId | null
  readonly overview: { readonly selected: boolean; readonly onSelect: () => void }
  readonly onSelect: (id: ThreadId) => void
  readonly onSelectProject: (id: ProjectId) => void
  readonly onOpenSettings: (account?: Account) => void
  readonly onAddProject: () => void
  readonly onCreateThread: (id: ProjectId) => void
  readonly onOpenFolder: (project: Project) => void
  readonly onRenameThread: (id: ThreadId, title: string) => void
  readonly onRenameProject: (id: ProjectId, name: string) => void
  readonly onPinThread: (id: ThreadId, on: boolean) => void
  readonly onMarkUnread: (id: ThreadId) => void
  readonly onArchiveThread: (id: ThreadId, on: boolean) => void
  readonly onExportThread: (id: ThreadId) => void
  readonly onFollowUp: (id: ThreadId) => void
  readonly onFork: (id: ThreadId) => void
  readonly onDeleteThread: (thread: Thread) => void
  /** Asks an agent to take something new out of the app. Null without the app's own project. */
  readonly onTakeOut: ((text: string) => void) | null
  /** Resolves to whether it was deleted. */
  readonly onDeleteProject: (project: Project) => Promise<boolean>
}) => {
  const groups = useAtomValue(groupsAtom)
  const deleted = useUndoDelete()
  const [closed, setClosed] = useAtom(closedProjectsAtom)
  const [openArchives, setOpenArchives] = useAtom(openArchivesAtom)
  const [filter, setFilter] = useAtom(filterAtom)
  const addProject = useRef<HTMLButtonElement>(null)
  const frame = useRef<HTMLElement>(null)
  /** While filtering, or it would get narrower with every letter. */
  const [width, setWidth] = useState<number | null>(null)
  const changeFilter = (next: string) => {
    if (next === '') setWidth(null)
    else if (width === null) setWidth(frame.current?.getBoundingClientRect().width ?? null)
    setFilter(next)
  }
  const isFilterable = needsFilter(props.threads)
  // Unseen, it would still decide what the next chat is.
  useEffect(() => {
    if (isFilterable) return () => setFilter('')
    setWidth(null)
  }, [isFilterable, setFilter])
  const collapse = (id: ProjectId, value: boolean) => setClosed(withOr(closed, id, value))
  const row = (thread: Thread) => (
    <ThreadRow
      key={thread.id}
      thread={thread}
      selected={thread.id === props.selected}
      onSelect={() => props.onSelect(thread.id)}
      onRename={(title) => props.onRenameThread(thread.id, title)}
      onPin={(on) => props.onPinThread(thread.id, on)}
      onMarkUnread={() => props.onMarkUnread(thread.id)}
      onArchive={(on) => props.onArchiveThread(thread.id, on)}
      onExport={() => props.onExportThread(thread.id)}
      onFollowUp={() => props.onFollowUp(thread.id)}
      onFork={() => props.onFork(thread.id)}
      onDelete={() => props.onDeleteThread(thread)}
    />
  )
  return (
    <SidebarFrame
      ref={frame}
      aria-label="Chats"
      style={width === null ? undefined : { minWidth: `min(${width}px, 40vw)` }}
    >
      <div className="px-2 pb-2">
        <button
          type="button"
          data-row
          aria-current={props.overview.selected}
          title={keysOf('overview')}
          className="flex w-full items-center gap-2 rounded py-1 pl-2 text-left hover:bg-line/60 aria-[current=true]:bg-line"
          onClick={props.overview.onSelect}
        >
          <Icon name="overview" />
          Overview
        </button>
      </div>
      {isFilterable && (
        <div className="px-2 pb-2">
          <input
            data-row
            aria-label="Filter chats"
            placeholder="Filter chats"
            // Its usual size would widen the sidebar.
            size={1}
            className="w-full rounded border border-line bg-bg px-2 py-0.5"
            value={filter}
            onChange={({ target }) => changeFilter(target.value)}
            onKeyDown={({ key, nativeEvent }) => key === 'Escape' && !nativeEvent.isComposing && changeFilter('')}
          />
        </div>
      )}
      <div className="relative flex-1 overflow-y-auto px-2">
        {groups.length === 0 && filter !== '' && <p className="px-2 text-muted">Nothing found.</p>}
        {groups.map(({ archived, archiveOpen, open, project, threads }) => (
          <section key={project.id} aria-label={project.name} className="not-first:mt-2">
            <ProjectHeader
              project={project}
              open={open}
              status={open ? null : statusOfAll(threads)}
              selected={project.id === props.selected}
              onSelect={() => props.onSelectProject(project.id)}
              onToggle={() => collapse(project.id, open)}
              onCreateThread={() => {
                collapse(project.id, false)
                // It would hide the new one.
                changeFilter('')
                props.onCreateThread(project.id)
              }}
              onOpenFolder={() => props.onOpenFolder(project)}
              onRename={(name) => props.onRenameProject(project.id, name)}
              onDelete={async ({ currentTarget }) => {
                if (!(await props.onDeleteProject(project))) return
                // Unless the user has already moved on.
                const { activeElement, body } = document
                if (activeElement === body || activeElement === currentTarget) addProject.current?.focus()
              }}
            />
            {/* Not in a box of their own: a list that is empty gives the focus to what is beside it. */}
            {open && (
              <ul data-keep className="pl-3">
                {threads.map(row)}
              </ul>
            )}
            {open && archived.length > 0 && (
              <>
                <button
                  type="button"
                  data-row
                  aria-expanded={archiveOpen}
                  className="flex w-full items-center gap-2 rounded py-1 pl-5 text-left text-xs text-muted hover:text-text"
                  onClick={() => setOpenArchives(withOr(openArchives, project.id, !archiveOpen))}
                >
                  <Icon name="chevron" className={`transition-transform ${archiveOpen ? 'rotate-90' : ''}`} />
                  Archived ({archived.length})
                </button>
                {archiveOpen && (
                  <ul data-keep aria-label="Archived" className="pl-3">
                    {archived.map(row)}
                  </ul>
                )}
              </>
            )}
          </section>
        ))}
      </div>
      {deleted && (
        // As wide as the sidebar is without it.
        <div className="flex w-0 min-w-full items-center gap-2 px-4 py-1 text-xs text-muted">
          <p role="status" className="min-w-0 flex-1 truncate">
            Deleted {deleted.title}
          </p>
          <button type="button" className="rounded text-text hover:underline" onClick={deleted.undo}>
            Undo
          </button>
        </div>
      )}
      <WhatsNew onTakeOut={props.onTakeOut} />
      <UsageList accounts={props.accounts} onOpen={props.onOpenSettings} />
      <div className="flex items-center gap-1 p-2">
        <button
          ref={addProject}
          type="button"
          className="flex-1 rounded border border-line px-3 py-1.5 hover:bg-line/60"
          onClick={props.onAddProject}
        >
          Add project
        </button>
        <IconButton icon="gear" label="Settings" onClick={() => props.onOpenSettings()} />
      </div>
    </SidebarFrame>
  )
}
