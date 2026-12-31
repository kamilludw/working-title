import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { isActive, type Project, type ProjectId, SCRATCH, type Thread, type ThreadId } from '../shared/domain.ts'
import type { Branch } from '../shared/rpc/branches.ts'
import { totalOf } from '../shared/rpc/git.ts'
import { branchIn, type Head, mayHang } from '../shared/rpc/worktrees.ts'
import { age } from './ages.ts'
import { MenuSearch, onMenuKey } from './BranchMenu.tsx'
import { Backend, type Call } from './backend.ts'
import { useBranches } from './branches.ts'
import { errorAtom, useCall } from './call.ts'
import { useChangesAtom } from './changes.ts'
import { best } from './fuzzy.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { useBranchName, useSuggestedBranch } from './suggestedBranch.ts'
import { openedAtom, openedProjectAtom, placeOf } from './ui.ts'
import { branchOf, headAtom, makingAtom, nameOf, repeatsBranch, worktreesAtom } from './worktrees.ts'

type CallIt = (request: Call) => Promise<boolean>

/** Nobody scrolls through more branches. */
const MAX_SHOWN = 100
/** From here on, a list needs a search box. */
const MANY = 8
const FIELD = 'w-full rounded border border-line bg-bg px-2 py-1 text-text'

const labelOf = (head: Head | null) => {
  switch (head?._tag) {
    case 'Branch':
      return head.name
    case 'Detached':
      return head.rebasing ?? head.commit.slice(0, 7)
    case 'Gone':
      return 'gone'
    default:
      return ''
  }
}

const Item = (props: {
  readonly icon: IconName
  readonly name: string
  readonly detail?: string | undefined
  readonly title?: string
  readonly current?: boolean
  readonly disabled?: boolean
  readonly onPick: () => void
}) => (
  <button
    type="button"
    data-item
    disabled={props.disabled}
    aria-current={props.current}
    title={props.title}
    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left outline-none! focus:bg-line disabled:opacity-60 aria-[current=true]:text-accent"
    onPointerMove={({ currentTarget }) => currentTarget.focus({ preventScroll: true })}
    onClick={props.onPick}
  >
    <Icon name={props.icon} />
    <span className="min-w-0 flex-1 truncate">{props.name}</span>
    {props.detail && <span className="max-w-48 truncate text-muted">{props.detail}</span>}
  </button>
)

const shortOf = (branch: string) => branch.replace(/^origin\//, '')

/** What a chat from an earlier message can start from. */
const BEFORE = 'the files before your message'

const PickBranch = (props: {
  readonly branches: ReadonlyArray<Branch>
  readonly onPick: (branch: Branch) => void
  /** Null when no files were kept. */
  readonly onFiles: (() => void) | null
}) => {
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => search.current?.focus(), [])
  const found = best(props.branches, query, ({ name }) => name, MAX_SHOWN)
  return (
    <>
      <MenuSearch
        ref={search}
        label="Search branches"
        query={query}
        onQuery={setQuery}
        onEnter={() => found[0] && props.onPick(found[0])}
      />
      <div className="max-h-72 overflow-y-auto">
        {props.onFiles && query === '' && <Item icon="undo" name={`T${BEFORE.slice(1)}`} onPick={props.onFiles} />}
        {found.map((branch) => (
          <Item
            key={branch.name}
            icon={branch.isRemote ? 'globe' : 'branch'}
            name={branch.name}
            detail={age(branch.at)}
            onPick={() => props.onPick(branch)}
          />
        ))}
      </div>
    </>
  )
}

/** Null for what a chat starts from by itself: the files before its message, or else the default branch. */
type OnCreate = (branch: string, base: string | null) => Promise<boolean>
const hasStartAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(Backend.use((client) => client('HasStart', { threadId }))),
)

const NewWorktree = (props: {
  readonly thread: Thread
  readonly initial: string
  /** With the conversation that it has, so from the commit that its folder is at. */
  readonly goesOn?: boolean
  readonly onCreate: OnCreate
}) => {
  const { id, projectId } = props.thread
  const result = useBranches(placeOf(projectId, null))
  const suggested = useSuggestedBranch(placeOf(projectId, id), result)
  const { input, name, setName } = useBranchName(props.initial, suggested)
  const hasStart = AsyncResult.getOrElse(useAtomValue(hasStartAtom(id)), () => false)
  const [base, setBase] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (picking) return
    input.current?.focus()
    if (name === suggested) input.current?.select()
  }, [picking])
  const branches = AsyncResult.isSuccess(result) ? result.value : []
  const branch = base ?? branches.find(({ isDefault }) => isDefault)?.name
  const from = base === null && hasStart ? BEFORE : branch && shortOf(branch)
  // It has a start already.
  const isNew = !branches.some((branch) => shortOf(branch.name) === shortOf(name.trim()))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || name.trim() === '') return
    setBusy(true)
    await props.onCreate(name, isNew ? base : null)
    setBusy(false)
  }
  if (picking)
    return (
      <PickBranch
        branches={branches}
        onPick={(branch) => {
          setBase(branch.isDefault && !hasStart ? null : branch.name)
          setPicking(false)
        }}
        onFiles={
          hasStart
            ? () => {
                setBase(null)
                setPicking(false)
              }
            : null
        }
      />
    )
  return (
    <form className="space-y-1 p-1" onSubmit={submit}>
      <div className="flex items-center gap-1">
        <input
          ref={input}
          data-item
          aria-label="Branch"
          placeholder={props.goesOn ? 'New branch' : 'New or existing branch'}
          spellCheck={false}
          value={name}
          className={FIELD}
          onChange={({ target }) => setName(target.value)}
        />
        <button
          type="submit"
          disabled={busy || (props.goesOn && !isNew)}
          className="rounded bg-accent px-2 py-1 text-bg disabled:opacity-40"
        >
          Create
        </button>
      </div>
      {props.goesOn && !isNew && <p className="px-1 text-muted">This branch is there already</p>}
      {!props.goesOn && from !== undefined && isNew && (
        <button
          type="button"
          data-item
          title="Where the new branch starts"
          className="flex max-w-full items-center gap-1 rounded px-1 text-muted hover:text-text"
          onClick={() => setPicking(true)}
        >
          <span className="truncate">From {from}</span>
          <Icon name="chevron" className="rotate-90" />
        </button>
      )}
    </form>
  )
}

const Choices = (props: {
  readonly thread: Thread
  readonly project: Project
  readonly onMove: (path: string | null) => void
  readonly onCreate: OnCreate
}) => {
  const { project, thread } = props
  const result = useAtomValue(worktreesAtom(project.id))
  const head = useAtomValue(headAtom(project.path))
  const [query, setQuery] = useState('')
  const [naming, setNaming] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const worktrees = AsyncResult.isSuccess(result)
    ? result.value.filter(({ gone, path }) => !gone && path !== project.path)
    : []
  const many = worktrees.length > MANY
  const found = best(worktrees, query, (it) => `${branchOf(it)} ${nameOf(it.path)}`, worktrees.length)
  // The search box only comes with the list.
  useEffect(() => {
    const { current } = content
    ;(current?.querySelector<HTMLElement>('input') ?? current?.querySelector<HTMLElement>('[data-item]'))?.focus()
  }, [many])
  return (
    <div ref={content}>
      {many && !naming && (
        <MenuSearch
          label="Search worktrees"
          query={query}
          onQuery={setQuery}
          onEnter={() => found[0] && props.onMove(found[0].path)}
        />
      )}
      <div className="max-h-72 overflow-y-auto">
        {query === '' && (
          <Item
            icon="folder"
            name="Project folder"
            detail={labelOf(head)}
            current={thread.worktree === null}
            onPick={() => props.onMove(null)}
          />
        )}
        {found.map((it) => (
          <Item
            key={it.path}
            icon="branch"
            name={branchOf(it)}
            detail={repeatsBranch(nameOf(it.path), branchOf(it)) ? undefined : nameOf(it.path)}
            title={`${branchOf(it)}\n${it.path}`}
            current={it.path === thread.worktree?.path}
            onPick={() => props.onMove(it.path)}
          />
        ))}
        {AsyncResult.isInitial(result) && <p className="px-2 py-1 text-muted">Loading…</p>}
      </div>
      {naming ? (
        <NewWorktree thread={thread} initial={query} onCreate={props.onCreate} />
      ) : (
        <Item icon="plus" name="New worktree…" onPick={() => setNaming(true)} />
      )}
    </div>
  )
}

/** Takes a chat with its conversation to a new worktree, once nothing would be left behind in its folder. */
const GoOn = (props: { readonly thread: Thread; readonly onCreate: OnCreate }) => {
  const { thread } = props
  const result = useAtomValue(useChangesAtom(placeOf(thread.projectId, thread.id), 'uncommitted'))
  const [naming, setNaming] = useState(false)
  if (naming)
    return (
      <div className="w-80 max-w-full">
        <NewWorktree thread={thread} initial="" goesOn onCreate={props.onCreate} />
      </div>
    )
  const changes = AsyncResult.isSuccess(result) ? result.value : null
  const isClean =
    changes?._tag === 'Repository' && changes.conflicts.length === 0 && totalOf(changes.groups).files === 0
  const why = isActive(thread.state) ? 'After this turn' : changes && !isClean ? 'Commit or stash first' : undefined
  return (
    <Item
      icon="plus"
      name="Go on in a new worktree…"
      detail={why}
      disabled={changes === null || why !== undefined}
      onPick={() => setNaming(true)}
    />
  )
}

/** The folder a thread works in. It can be chosen until the agent has a conversation, which belongs to its folder. */
export const WherePicker = ({
  thread,
  call,
  onChange,
}: {
  readonly thread: Thread
  readonly call: CallIt
  /** Sends what changes the folder, so that a message right after it waits. */
  readonly onChange: CallIt
}) => {
  const project = useAtomValue(openedProjectAtom)
  const path = thread.worktree?.path ?? project?.path ?? null
  const head = useAtomValue(headAtom(path))
  const making = useAtomValue(makingAtom(thread.id))
  const setOpened = useAtomSet(openedAtom)
  const setError = useAtomSet(errorAtom)
  const [open, setOpen] = useState(false)
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  // The one of a worktree is still unknown just after choosing it.
  if (!project || path === null || (!thread.worktree && (head === null || head._tag === 'NoRepo'))) return null
  if (making)
    return (
      <span role="status" className="flex items-center gap-2 py-1" title={making.branch}>
        <Icon name="branch" />
        <span className="max-w-60 truncate">{making.branch}</span>
        <span>{making.step}…</span>
        {mayHang(making) && (
          <IconButton
            icon="stop"
            label="Stop"
            title={`Stop ${making.step === 'Setting up' ? 'the setup' : making.step === 'Copying files' ? 'copying' : 'the checkout'}. Messages wait then`}
            onClick={() => void call((client) => client('StopWorktree', { threadId: thread.id }))}
          />
        )}
      </span>
    )

  const { worktree } = thread
  // A worktree is named after its branch, and there is little room.
  const isNamed = worktree !== null && branchIn(head) !== null
  const free = thread.providerThreadOf === null
  const close = () => menu.current?.hidePopover()
  const folder = worktree ? nameOf(worktree.path) : 'Project folder'
  const newChat = () => {
    close()
    void call((client) =>
      client('CreateThread', { projectId: project.id, path: worktree?.path ?? null }).pipe(
        Effect.tap((created) => Effect.sync(() => setOpened(created.id))),
      ),
    )
  }
  const create = async (wanted: { readonly branch: string; readonly base?: string; readonly from?: ThreadId }) => {
    const started = await onChange((client) => client('CreateWorktree', { threadId: thread.id, ...wanted }))
    if (started) close()
    return started
  }
  const inside: ReactNode = free ? (
    <Choices
      thread={thread}
      project={project}
      onMove={(path) => {
        close()
        void onChange((client) => client('MoveThread', { threadId: thread.id, path }))
      }}
      onCreate={(branch, base) => create({ branch, ...(base === null ? { from: thread.id } : { base }) })}
    />
  ) : (
    <>
      <p className="px-2 py-1 text-muted">
        <span className="block">{folder}</span>
        <span className="block">{labelOf(head)}</span>
      </p>
      <Item icon="plus" name="New chat here" onPick={newChat} />
      {open && head?._tag !== 'Gone' && (
        <GoOn thread={thread} onCreate={(branch) => create({ branch, from: thread.id })} />
      )}
      <Item
        icon="folder"
        name="Open the folder"
        onPick={async () => {
          close()
          setError(await window.bridge.openFolder(path))
        }}
      />
    </>
  )
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-label={`Works in: ${folder}, ${labelOf(head)}`}
        title={`${head?._tag === 'Detached' && head.rebasing ? 'Rebasing ' : ''}${labelOf(head)}\n${path}`}
        disabled={free && isActive(thread.state)}
        // Lines break by the basis, so a long name gives way before the choices next to it do.
        className={`flex min-w-0 ${isNamed ? 'max-w-max grow basis-24' : ''} items-center gap-2 rounded py-1 enabled:hover:text-text ${head?._tag === 'Gone' ? 'text-warn' : ''}`}
      >
        <Icon name="branch" />
        {!isNamed && <span className="max-w-40 truncate">{folder}</span>}
        <span className="max-w-40 truncate">{labelOf(head)}</span>
        <Icon name="chevron" className="rotate-90" />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="dialog"
        aria-label="Where to work"
        className={`menu dropdown ${free ? 'w-96' : ''}`}
        onKeyDown={onMenuKey}
        onToggle={({ newState }) => {
          setOpen(newState === 'open')
          if (newState === 'open' && !free) menu.current?.querySelector<HTMLElement>('[data-item]')?.focus()
        }}
      >
        {(open || !free) && inside}
      </div>
    </>
  )
}

/** For a project whose folder is gone. Moves nothing. */
export const ChooseFolder = ({ projectId }: { readonly projectId: ProjectId }) => {
  const call = useCall()
  return (
    <button
      type="button"
      className="shrink-0 underline"
      onClick={async () => {
        const path = await window.bridge.pickFolder()
        if (path !== null) await call((client) => client('MoveProject', { projectId, path }))
      }}
    >
      Choose folder…
    </button>
  )
}

/** Says that a thread has lost its folder, and how to go on. */
export const GoneFolder = ({ thread, call }: { readonly thread: Thread; readonly call: CallIt }) => {
  const project = useAtomValue(openedProjectAtom)
  const { worktree } = thread
  const path = worktree?.path ?? project?.path ?? null
  const head = useAtomValue(headAtom(path))
  if (path === null || head?._tag !== 'Gone') return null
  return (
    <p role="status" className="mx-auto flex w-full max-w-3xl items-baseline gap-3 px-5 pb-2 text-xs text-warn">
      <span className="min-w-0 truncate" title={path}>
        This {worktree ? 'chat' : 'project'}’s folder is gone: {nameOf(path)}
      </span>
      {worktree ? (
        <button
          type="button"
          disabled={isActive(thread.state)}
          className="shrink-0 underline disabled:opacity-50"
          onClick={() => void call((client) => client('MoveThread', { threadId: thread.id, path: null }))}
        >
          Use the project folder
        </button>
      ) : (
        thread.projectId !== SCRATCH && <ChooseFolder projectId={thread.projectId} />
      )}
    </p>
  )
}
