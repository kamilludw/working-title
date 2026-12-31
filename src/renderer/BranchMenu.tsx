import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, type KeyboardEvent, type ReactNode, type Ref, useEffect, useRef, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { Branch, BranchAction, Start } from '../shared/rpc/branches.ts'
import type { Repository } from '../shared/rpc/git.ts'
import { age, dateOf } from './ages.ts'
import { workspaceAtom } from './backend.ts'
import { useBranches, useUndisturbed } from './branches.ts'
import { errorAtom, messageOf, useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { best } from './fuzzy.ts'
import { useShowCommit } from './history.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { Segments } from './Switch.tsx'
import { useBranchName, useSuggestedBranch } from './suggestedBranch.ts'
import { openedAtom, terminalTallAtom } from './ui.ts'
import { useSlowAction } from './useGit.ts'
import { nameOf } from './worktrees.ts'

/** Nobody scrolls through more. */
const MAX_SHOWN = 100
const FIELD = 'min-w-0 flex-1 rounded border border-line bg-bg px-2 py-1 text-text'
export const ITEM =
  'flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left outline-none! focus:bg-line aria-[current=true]:text-accent disabled:opacity-40'

/** Arrow keys go through what is marked with `data-item`, and letters into the search box. */
export const onMenuKey = (event: KeyboardEvent<HTMLElement>) => {
  if (event.nativeEvent.isComposing) return
  // A key held down since opening the menu must not choose anything.
  if (event.key === 'Enter' && event.repeat) return event.preventDefault()
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (/^\S$/.test(event.key) && !event.metaKey && !event.ctrlKey && !(event.target instanceof HTMLInputElement))
    event.currentTarget.querySelector<HTMLElement>('input[type=search]')?.focus()
  if (!step) return
  event.preventDefault()
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-item]:enabled')]
  items.at((items.indexOf(event.target as HTMLElement) + step) % items.length)?.focus()
}

/** The search box above the list of a menu. Enter is for its first result, once something is typed. */
export const MenuSearch = (props: {
  readonly ref?: Ref<HTMLInputElement>
  readonly label: string
  readonly query: string
  readonly onQuery: (query: string) => void
  readonly onEnter: () => void
}) => (
  <input
    ref={props.ref}
    type="search"
    data-item
    aria-label={props.label}
    placeholder="Search"
    spellCheck={false}
    value={props.query}
    className={`mb-1 w-full ${FIELD}`}
    onChange={({ target }) => props.onQuery(target.value)}
    onKeyDown={(event) => {
      if (event.key !== 'Enter' || event.repeat || event.nativeEvent.isComposing || props.query === '') return
      // Or it would also press the button that gets the focus when the menu closes, and open it again.
      event.preventDefault()
      props.onEnter()
    }}
  />
)

export const Item = (props: {
  readonly icon: IconName
  readonly children: ReactNode
  readonly title?: string
  readonly onPick: () => void
}) => (
  <button
    type="button"
    data-item
    title={props.title}
    className={ITEM}
    onPointerMove={({ currentTarget }) => currentTarget.focus({ preventScroll: true })}
    onClick={props.onPick}
  >
    <Icon name={props.icon} className="text-muted" />
    <span className="min-w-0 flex-1 truncate">{props.children}</span>
  </button>
)

/** Asks for the name of a branch. */
const NameForm = (props: {
  readonly initial: string
  readonly suggested?: string
  readonly button: string
  readonly children?: ReactNode
  readonly onSubmit: (name: string) => void
}) => {
  const { input, name, setName } = useBranchName(props.initial, props.suggested ?? '')
  useEffect(() => input.current?.select(), [])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (name.trim() !== '') props.onSubmit(name)
  }
  return (
    <form className="space-y-1.5 p-1" onSubmit={submit}>
      <div className="flex gap-1.5">
        <input
          ref={input}
          aria-label="Branch name"
          placeholder="Branch name"
          spellCheck={false}
          value={name}
          className={FIELD}
          onChange={({ target }) => setName(target.value)}
        />
        <button
          type="submit"
          disabled={name.trim() === ''}
          className="rounded bg-accent px-2 py-1 text-bg disabled:opacity-40"
        >
          {props.button}
        </button>
      </div>
      {props.children}
    </form>
  )
}

/** Makes a branch and switches to it. `at` is null for where the user can choose between here and `base`. */
export const NewBranch = (props: {
  readonly initial?: string
  readonly suggested?: string
  readonly at: Extract<Start, { _tag: 'At' }> | null
  readonly base: string | null
  readonly onMake: (action: BranchAction) => void
}) => {
  const { at, base, initial = '', onMake, suggested = '' } = props
  const [from, setFrom] = useState<'here' | 'base'>('here')
  const start: Start = at ?? (from === 'base' && base !== null ? { _tag: 'Base', name: base } : { _tag: 'Here' })
  return (
    <NameForm
      initial={initial}
      suggested={suggested}
      button="Create"
      onSubmit={(name) => onMake({ _tag: 'NewBranch', name, start, stash: false })}
    >
      {at === null && base !== null && (
        <div className="flex items-center gap-2 px-1 text-muted">
          From
          <Segments
            label="Where it starts"
            options={[
              { id: 'here', name: 'Here' },
              { id: 'base', name: base },
            ]}
            value={from}
            disabled={false}
            onChange={(id) => setFrom(id === 'base' ? 'base' : 'here')}
          />
        </div>
      )}
    </NameForm>
  )
}

/** Opens the chat that works in a folder, or a new one there. */
const useOpenChatIn = ({ projectId }: Place) => {
  const workspace = useAtomValue(workspaceAtom)
  const setOpened = useAtomSet(openedAtom)
  const call = useCall()
  return (path: string) => {
    if (!AsyncResult.isSuccess(workspace)) return
    const { projects, threads } = workspace.value
    const isProject = projects.find(({ id }) => id === projectId)?.path === path
    const chat = threads.find(
      (it) => it.projectId === projectId && !it.archived && (it.worktree?.path === path || (isProject && !it.worktree)),
    )
    if (chat) return setOpened(chat.id)
    void call((client) =>
      client('CreateThread', { projectId, path: isProject ? null : path }).pipe(
        Effect.tap(({ id }) => Effect.sync(() => setOpened(id))),
      ),
    )
  }
}

type Mode =
  | { readonly _tag: 'List' }
  | { readonly _tag: 'New'; readonly name: string }
  | { readonly _tag: 'Rename'; readonly name: string }

const Branches = (props: {
  readonly place: Place
  readonly repository: Repository
  readonly onClose: () => void
  readonly run: (action: BranchAction) => void
}) => {
  const { onClose, place, repository, run } = props
  const result = useBranches(place)
  const suggested = useSuggestedBranch(place, result)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<Mode>({ _tag: 'List' })
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => search.current?.focus(), [])
  const openChatIn = useOpenChatIn(place)
  const show = useShowCommit(place)
  const setError = useAtomSet(errorAtom)
  const call = useCall()
  const branches = AsyncResult.isSuccess(result) ? result.value : []
  const found = best(branches, query, ({ name }) => name, MAX_SHOWN)
  const { base, branch: current } = repository
  const act = (action: BranchAction) => {
    onClose()
    run(action)
  }
  const pick = ({ isRemote, name, worktree }: Branch) => {
    if (name === current) return onClose()
    if (worktree === null) return act({ _tag: 'Switch', name, isRemote, stash: false })
    onClose()
    if (worktree.gone)
      setError(`${name} is checked out in ${worktree.path}, which is gone. Remove that worktree first.`)
    else openChatIn(worktree.path)
  }
  /** Whether Enter was pressed before the list was there. */
  const [picking, setPicking] = useState(false)
  useEffect(() => {
    if (!picking || AsyncResult.isInitial(result)) return
    setPicking(false)
    // Whoever went on to something else in the menu doesn't want it any more.
    if (found[0] && search.current === document.activeElement) pick(found[0])
  }, [picking, result])
  /** The one that git looks at before it is deleted. */
  const [removing, setRemoving] = useState<string | null>(null)
  const remove = async ({ commit, name }: Branch) => {
    setRemoving(name)
    let state = { unmerged: 0, alone: 0 }
    const isKnown = await call((client) =>
      client('InspectBranch', { place, name }).pipe(Effect.tap((it) => Effect.sync(() => (state = it)))),
    )
    // Whoever closed the menu or went on to something else in it doesn't want it any more.
    if (search.current === null) return
    onClose()
    if (!isKnown) return
    if (state.unmerged > 0 && !(await window.bridge.confirmGit({ _tag: 'DeleteBranch', name, ...state }))) return
    run({ _tag: 'DeleteBranch', name, commit })
  }
  const showCommit = () => {
    onClose()
    void call((client) =>
      client('FindCommit', { place, hash: query.trim() }).pipe(
        Effect.tap((commit) =>
          Effect.sync(() =>
            commit === null ? setError(`There is no commit ${query.trim()} here.`) : show(commit, null),
          ),
        ),
      ),
    )
  }

  if (mode._tag === 'New')
    return <NewBranch initial={mode.name} suggested={suggested} at={null} base={base?.from ?? null} onMake={act} />
  if (mode._tag === 'Rename')
    return (
      <NameForm
        initial={mode.name}
        button="Rename"
        onSubmit={(to) => (to.trim() === mode.name ? onClose() : act({ _tag: 'RenameBranch', name: mode.name, to }))}
      />
    )
  return (
    <>
      <MenuSearch
        ref={search}
        label="Search branches"
        query={query}
        onQuery={(query) => {
          setQuery(query)
          setPicking(false)
        }}
        onEnter={() => setPicking(true)}
      />
      <ul aria-label="Branches" className="max-h-80 overflow-y-auto">
        {found.map((branch) => {
          const { at, isDefault, isRemote, name, worktree } = branch
          const isHere = name === current
          const elsewhere = isHere ? null : worktree
          return (
            <li key={name} aria-busy={removing === name} className="flex items-center">
              <button
                type="button"
                data-item
                aria-current={isHere}
                title={elsewhere ? `${name}\nOpen in ${elsewhere.path}` : `${name}\n${dateOf(at)}`}
                className={ITEM}
                onPointerMove={({ currentTarget }) => currentTarget.focus({ preventScroll: true })}
                onClick={() => pick(branch)}
              >
                <Icon name={isHere ? 'check' : elsewhere ? 'folder' : isRemote ? 'globe' : 'branch'} />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <span className="max-w-40 shrink-0 truncate text-muted">
                  {elsewhere ? nameOf(elsewhere.path) : age(at)}
                </span>
              </button>
              {!isRemote && !elsewhere && !isDefault && (
                <IconButton
                  icon="pencil"
                  label={`Rename ${name}`}
                  title="Rename"
                  onClick={() => setMode({ _tag: 'Rename', name })}
                />
              )}
              {!isRemote && !isHere && !elsewhere && !isDefault && (
                <IconButton
                  icon="trash"
                  label={`Delete ${name}`}
                  title="Delete"
                  pending={removing !== null}
                  onClick={() => void remove(branch)}
                />
              )}
            </li>
          )
        })}
      </ul>
      {AsyncResult.isInitial(result) && <p className="px-2 py-1 text-muted">Loading…</p>}
      {AsyncResult.isFailure(result) && <p className="px-2 py-1 text-bad">{messageOf(result.cause)}</p>}
      <div className="mt-1 border-t border-line pt-1">
        {/^[0-9a-f]{4,64}$/i.test(query.trim()) && (
          <Item icon="history" onPick={showCommit}>
            Show commit {query.trim()}
          </Item>
        )}
        <Item icon="plus" onPick={() => setMode({ _tag: 'New', name: query })}>
          New branch…
        </Item>
      </div>
    </>
  )
}

/** The branch of the folder, and all others behind it. */
export const BranchMenu = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const { branch, commit } = repository
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const setTall = useAtomSet(terminalTallAtom)
  const toggle = () => {
    // It would hide the menu.
    setTall(false)
    if (button.current) menu.current?.togglePopover({ source: button.current })
  }
  useAppCommands(busy ? [] : [{ id: 'git-Branches', run: toggle }])
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Branch: ${branch ?? commit?.slice(0, 7) ?? 'none'}`}
        title={branch ?? 'No branch: a loose commit is checked out'}
        disabled={busy}
        // Pressing it would close the menu first, and then open it again.
        onPointerDown={(event) => open && event.preventDefault()}
        onClick={() => (open ? menu.current?.hidePopover() : toggle())}
        className="-ml-1 flex min-w-0 items-center gap-2 rounded px-1 hover:bg-panel"
      >
        <Icon name="branch" className="text-muted" />
        <span className="truncate">{branch ?? commit?.slice(0, 7)}</span>
        <Icon name="chevron" className="rotate-90 text-muted" />
      </button>
      <div
        ref={menu}
        popover="auto"
        role="dialog"
        aria-label="Branches"
        className="menu w-96 [position-area:bottom_span-right]"
        onKeyDown={onMenuKey}
        onToggle={({ newState }) => setOpen(newState === 'open')}
      >
        {open && (
          <Branches
            place={place}
            repository={repository}
            onClose={() => menu.current?.hidePopover()}
            run={async (action) => {
              // Neither renaming nor deleting changes anything for who works here.
              const isQuiet = action._tag === 'RenameBranch' || action._tag === 'DeleteBranch'
              if (isQuiet || (await undisturbed())) run(action)
            }}
          />
        )}
      </div>
    </>
  )
}
