import { RegistryContext, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { isActive, type Project, type ProjectId } from '../shared/domain.ts'
import { count } from '../shared/markdown.ts'
import type { ListedWorktree, Loss, WorktreeState } from '../shared/rpc/worktrees.ts'
import { BRANCH_PATTERN } from '../shared/ticket.ts'
import { age } from './ages.ts'
import { Backend, type Call, workspaceAtom } from './backend.ts'
import { errorAtom, useCall } from './call.ts'
import { chatsIn } from './chats.ts'
import { unsavedIn } from './files/state.ts'
import { sizeOf } from './healthReport.ts'
import { Icon, IconButton } from './Icon.tsx'
import { usePorts } from './Ports.tsx'
import { holds } from './projectRows.ts'
import { inspectWorktree, removeWorktrees } from './removeWorktrees.ts'
import { branchPatternAtom } from './startAtoms.ts'
import { openedAtom } from './ui.ts'
import { branchOf, makingsAtom, nameOf, setupAtom, statesAtom, worktreesAtom } from './worktrees.ts'

/** How many are shown at first. */
const FEW = 10
const LINK = 'rounded text-muted hover:text-text disabled:opacity-50 disabled:hover:text-muted'
const FIXED: Record<NonNullable<ListedWorktree['fixed']>, string> = {
  main: 'The repo itself',
  project: 'The folder of a project',
  parent: 'Has other worktrees inside',
  locked: 'Locked with git worktree lock',
}

/** Two lists of the same worktrees must share an atom, so this goes by text. */
const sizeAtom = Atom.family((key: string) => {
  const [projectId = '', path = ''] = key.split('\n')
  return Backend.runtime.atom(
    Backend.use((client) => client('MeasureWorktree', { projectId: projectId as ProjectId, path })),
  )
})
const Size = (props: { readonly projectId: ProjectId; readonly path: string }) => {
  const size = useAtomValue(sizeAtom(`${props.projectId}\n${props.path}`))
  if (AsyncResult.isInitial(size)) return <span>…</span>
  return <span>{AsyncResult.isSuccess(size) ? sizeOf(size.value) : '?'}</span>
}

/** Whether this Mac has work of it that no server has. */
const isOnlyHere = (state: WorktreeState | null | undefined) => !!state && (!isLossless(state.loss) || !!state.unpushed)
const isLossless = ({ commits, files, repositories }: Loss) => commits + files + repositories === 0

const Facts = ({ gone, state }: { readonly gone: boolean; readonly state: WorktreeState | null | undefined }) => {
  if (state === undefined) return <span>…</span>
  if (state === null) return <span className="text-warn">can’t be read</span>
  const { ahead, behind, loss, merged, unpushed } = state
  return (
    <>
      {gone && <span className="text-warn">folder gone</span>}
      {loss.files > 0 && <span className="text-warn">{loss.files} changed</span>}
      {loss.commits > 0 && <span className="text-warn">{count(loss.commits, 'loose commit')}</span>}
      {loss.repositories > 0 && <span className="text-warn">{count(loss.repositories, 'repo')} inside</span>}
      {!!unpushed && (
        <span className="text-warn" title={`${count(unpushed, 'commit')} on no server`}>
          {unpushed} not pushed
        </span>
      )}
      {merged ? (
        <span className="text-accent">merged</span>
      ) : (
        <>
          {!!ahead && <span title={`${count(ahead, 'commit')} ahead of the default branch`}>↑{ahead}</span>}
          {!!behind && <span title={`${count(behind, 'commit')} behind the default branch`}>↓{behind}</span>}
        </>
      )}
    </>
  )
}

/** The worktrees of a project's repo, whoever made them. */
export const WorktreeList = ({ project }: { readonly project: Project }) => {
  const projectId = project.id
  const workspace = useAtomValue(workspaceAtom)
  const result = useAtomValue(worktreesAtom(projectId))
  const refresh = useAtomRefresh(worktreesAtom(projectId))
  const inspected = useAtomValue(statesAtom(projectId))
  const makings = useAtomValue(makingsAtom)
  const ports = usePorts(projectId)
  const registry = useContext(RegistryContext)
  const call = useCall()
  const setOpened = useAtomSet(openedAtom)
  const setError = useAtomSet(errorAtom)
  const [all, setAll] = useState(false)
  const [onlyHere, setOnlyHere] = useState(false)
  const [sizes, setSizes] = useState(false)
  /** The paths that are ticked, while cleaning up. */
  const [ticked, setTicked] = useState<ReadonlySet<string> | null>(null)
  /** Being removed, and how many of those are done. */
  const [removing, setRemoving] = useState<{ readonly paths: ReadonlyArray<string>; readonly done: number } | null>(
    null,
  )

  if (AsyncResult.isFailure(result)) return <span className="text-bad">Could not list them.</span>
  if (!AsyncResult.isSuccess(result) || !AsyncResult.isSuccess(workspace))
    return <span className="text-muted">Loading…</span>
  const worktrees = result.value
  const states = AsyncResult.isSuccess(inspected) ? inspected.value : new Map<string, WorktreeState | null>()
  const looking = AsyncResult.isInitial(inspected) || inspected.waiting
  /** Why it can't go now, or null. */
  const busyWith = (path: string) => {
    if (makings?.some((making) => making.path === path)) return 'Still being made'
    return chatsIn(workspace.value, path).some(({ state }) => isActive(state)) ? 'A chat is working here' : null
  }
  /** Why it can't go without a second thought, or null. */
  const keptFor = ({ fixed, path }: ListedWorktree) => {
    if (fixed) return FIXED[fixed]
    const busy = busyWith(path)
    if (busy) return busy
    if (unsavedIn(registry, path).length > 0) return 'Has unsaved text'
    const state = states.get(path)
    return state && isLossless(state.loss) ? null : 'Has work that is nowhere else'
  }
  const chosen = worktrees.filter((it) => ticked?.has(it.path) && keptFor(it) === null)

  const remove = (which: ReadonlyArray<ListedWorktree>, known: ReadonlyMap<string, WorktreeState | null>): Call => {
    const wanted = which.flatMap((worktree) => {
      const state = known.get(worktree.path)
      return state ? [{ worktree, state, chats: chatsIn(workspace.value, worktree.path).map(({ id }) => id) }] : []
    })
    return Effect.fnUntraced(function* (client) {
      const paths = wanted.map(({ worktree }) => worktree.path)
      const problems = yield* removeWorktrees(client, registry, projectId, wanted, {
        onRemove: (done) => setRemoving({ paths, done }),
      })
      if (problems === null) return
      setTicked(null)
      setRemoving(null)
      refresh()
      if (problems.length > 0) return yield* Effect.fail({ message: problems.join('\n') })
    })
  }
  /** Looks again first: the list may be old by now. */
  const removeOne = (worktree: ListedWorktree) =>
    call((client) =>
      inspectWorktree(client, projectId, worktree.path).pipe(
        Effect.flatMap((state) => remove([worktree], new Map([[worktree.path, state]]))(client)),
      ),
    )
  const newChat = (path: string) =>
    call((client) =>
      client('CreateThread', { projectId, path: path === project.path ? null : path }).pipe(
        Effect.tap((created) => Effect.sync(() => setOpened(created.id))),
      ),
    )
  const tick = (path: string, on: boolean) => {
    const next = new Set(ticked)
    if (on) next.add(path)
    else next.delete(path)
    setTicked(next)
  }
  const here = worktrees
    .filter(({ path }) => isOnlyHere(states.get(path)))
    .toSorted((a, b) => (states.get(a.path)?.committedAt ?? 0) - (states.get(b.path)?.committedAt ?? 0))
  const listed = onlyHere && !ticked ? here : worktrees
  const shown = all || ticked || onlyHere ? listed : listed.slice(0, FEW)
  return (
    <div className="space-y-2">
      <div className="flex gap-4">
        {ticked ? (
          <>
            <button
              type="button"
              disabled={chosen.length === 0 || removing !== null}
              className="rounded text-bad disabled:opacity-50"
              onClick={() => void call(remove(chosen, states))}
            >
              {removing ? `Removing ${removing.done + 1} of ${removing.paths.length}…` : `Remove ${chosen.length}…`}
            </button>
            <button type="button" disabled={removing !== null} className={LINK} onClick={() => setTicked(null)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <span className="flex-1 text-muted">{worktrees.length}</span>
            {worktrees.length > 0 && (
              <button type="button" className={LINK} aria-pressed={sizes} onClick={() => setSizes(!sizes)}>
                {sizes ? 'Hide sizes' : 'Show sizes'}
              </button>
            )}
            {(here.length > 0 || onlyHere) && (
              <button
                type="button"
                disabled={looking}
                className={`${LINK} aria-pressed:text-text`}
                aria-pressed={onlyHere}
                title="Changes and commits that no server has, the oldest first"
                onClick={() => setOnlyHere(!onlyHere)}
              >
                Only here ({here.length})
              </button>
            )}
            {worktrees.length > 1 && (
              <button
                type="button"
                disabled={looking || removing !== null}
                className={LINK}
                title="Pick the merged ones to remove"
                onClick={() =>
                  setTicked(
                    new Set(
                      worktrees
                        .filter((it) => states.get(it.path)?.merged && keptFor(it) === null)
                        .map(({ path }) => path),
                    ),
                  )
                }
              >
                {looking ? 'Checking…' : 'Clean up'}
              </button>
            )}
          </>
        )}
      </div>
      <ul>
        {shown.map((worktree) => {
          const { fixed, gone, path } = worktree
          const [name, branch, state, kept] = [nameOf(path), branchOf(worktree), states.get(path), keptFor(worktree)]
          const chats = chatsIn(workspace.value, path).length
          return (
            <li key={path} data-row className={`flex items-center gap-x-3 ${ticked ? '' : 'flex-wrap'}`}>
              {/* biome-ignore lint/a11y/noLabelWithoutControl: it labels the checkbox when there is one. */}
              <label
                className={`flex min-w-0 flex-1 items-center gap-2 has-disabled:opacity-50 ${ticked ? '' : 'basis-48'}`}
                title={ticked ? (kept ?? path) : path}
              >
                {ticked ? (
                  <input
                    type="checkbox"
                    aria-label={name}
                    className="size-3.5 shrink-0 accent-accent"
                    checked={ticked.has(path) && kept === null}
                    disabled={kept !== null || removing !== null}
                    onChange={({ target }) => tick(path, target.checked)}
                  />
                ) : (
                  <Icon name="branch" className="text-muted" />
                )}
                <span className="truncate">{branch}</span>
              </label>
              <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted">
                <Facts gone={gone} state={state} />
                {ports[path] !== undefined && <span title="Its first port">:{ports[path]}</span>}
                {chats > 0 && <span>{count(chats, 'chat')}</span>}
                {sizes && !gone && <Size projectId={projectId} path={path} />}
                <span className="w-10 text-right" title="Since the last commit">
                  {state?.committedAt ? age(state.committedAt) : ''}
                </span>
                {!ticked && (
                  <span className="ml-1 flex">
                    <IconButton
                      icon="plus"
                      label={`New chat in ${name}`}
                      disabled={gone}
                      onClick={() => newChat(path)}
                    />
                    <IconButton
                      icon="folder"
                      label={`Open the folder ${name}`}
                      disabled={gone}
                      onClick={async () => setError(await window.bridge.openFolder(path))}
                    />
                    <IconButton
                      icon="trash"
                      label={`Remove ${name}`}
                      title={(fixed ? FIXED[fixed] : busyWith(path)) ?? undefined}
                      disabled={fixed !== null || busyWith(path) !== null || removing !== null}
                      onClick={() => removeOne(worktree)}
                    />
                  </span>
                )}
              </span>
            </li>
          )
        })}
      </ul>
      {shown.length < listed.length && (
        <button type="button" className={LINK} onClick={() => setAll(true)}>
          Show all {worktrees.length}
        </button>
      )}
    </div>
  )
}

/** Saves on Enter, and when the user leaves it or the page. */
export const SavedInput = (props: {
  readonly label: string
  readonly placeholder: string
  readonly value: string
  readonly onSave: (text: string) => Promise<void>
}) => {
  const { value } = props
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef(props)
  latest.current = props
  /** What was sent last, until the saved value changes. */
  const sent = useRef<string | null>(null)
  const save = (typed: string, again: boolean) => {
    const text = typed.trim()
    if (text === sent.current ? !again : sent.current === null && text === latest.current.value) return
    sent.current = text
    void latest.current.onSave(text)
  }

  const shown = useRef(value)
  // What is saved can be another text than was sent. The user may be typing on by then.
  useLayoutEffect(() => {
    const field = input.current
    if (value === shown.current || !field) return
    if (field.value === shown.current || field.value.trim() === sent.current) field.value = value
    shown.current = value
    sent.current = null
  }, [value])
  // React tells nobody that a field it removes loses the focus.
  useLayoutEffect(() => {
    const field = input.current
    return () => {
      if (field) save(field.value, false)
    }
  }, [])
  return (
    <input
      ref={input}
      aria-label={props.label}
      placeholder={props.placeholder}
      spellCheck={false}
      defaultValue={value}
      className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-xs"
      onKeyDown={({ currentTarget, key, nativeEvent, repeat }) => {
        if (key === 'Enter' && !nativeEvent.isComposing && !repeat) save(currentTarget.value, true)
      }}
      onBlur={({ target }) => save(target.value, false)}
    />
  )
}

export const useHasSetup = (projectId: ProjectId) => holds(useAtomValue(setupAtom(projectId)), Boolean)
/** The command that prepares every new worktree of a project. Only the user sets it, never the repo. */
export const SetupCommand = ({ projectId }: { readonly projectId: ProjectId }) => {
  const saved = useAtomValue(setupAtom(projectId))
  const refresh = useAtomRefresh(setupAtom(projectId))
  const call = useCall()
  if (!AsyncResult.isSuccess(saved)) return null
  return (
    <SavedInput
      label="Setup command"
      placeholder="Such as pnpm install or uv sync"
      value={saved.value ?? ''}
      onSave={async (command) => {
        if (await call((client) => client('SetSetup', { projectId, command }))) refresh()
      }}
    />
  )
}

export const useHasBranchPattern = (projectId: ProjectId) => holds(useAtomValue(branchPatternAtom(projectId)), Boolean)
/** How the branches for a project's tickets are named. */
export const BranchPattern = ({ projectId }: { readonly projectId: ProjectId }) => {
  const saved = useAtomValue(branchPatternAtom(projectId))
  const refresh = useAtomRefresh(branchPatternAtom(projectId))
  const call = useCall()
  if (!AsyncResult.isSuccess(saved)) return null
  return (
    <SavedInput
      label="Ticket branches"
      placeholder={BRANCH_PATTERN}
      value={saved.value ?? ''}
      onSave={async (pattern) => {
        if (await call((client) => client('SetBranchPattern', { projectId, pattern }))) refresh()
      }}
    />
  )
}
