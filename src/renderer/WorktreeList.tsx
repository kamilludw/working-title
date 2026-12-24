import { useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useState } from 'react'
import { isActive, type Project, type ProjectId, type Thread } from '../shared/domain.ts'
import type { ListedWorktree, Loss, WorktreeState } from '../shared/rpc/worktrees.ts'
import { BRANCH_PATTERN } from '../shared/ticket.ts'
import { Backend, type Call } from './backend.ts'
import { errorAtom, useCall } from './call.ts'
import { Icon, IconButton } from './Icon.tsx'
import { usePorts } from './Ports.tsx'
import { inspectWorktree, removeWorktrees } from './removeWorktrees.ts'
import { branchPatternAtom } from './startAtoms.ts'
import { openedAtom } from './ui.ts'
import { branchOf, nameOf, setupAtom, statesAtom, worktreesAtom } from './worktrees.ts'

/** How many are shown at first. */
const FEW = 10
const LINK = 'rounded text-muted hover:text-text disabled:opacity-50 disabled:hover:text-muted'
const FIXED: Record<NonNullable<ListedWorktree['fixed']>, string> = {
  main: 'The repo itself',
  project: 'The folder of a project',
  parent: 'Has other worktrees inside',
  locked: 'Locked with git worktree lock',
}

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? '' : 's'}`
const HOUR = 3_600_000
/** How long ago that was, as short as can be. */
const age = (at: number) => {
  const hours = Math.max(0, Date.now() - at) / HOUR
  if (hours < 1) return 'now'
  if (hours < 24) return `${Math.floor(hours)} h`
  return hours < 24 * 60 ? `${Math.floor(hours / 24)} d` : `${Math.floor(hours / 24 / 30)} mo`
}
const gigabytes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const sizeOf = (bytes: number) =>
  bytes >= 1e9 ? `${gigabytes.format(bytes / 1e9)} GB` : `${Math.ceil(bytes / 1e6)} MB`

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
export const WorktreeList = ({
  project,
  threads,
}: {
  readonly project: Project
  readonly threads: ReadonlyArray<Thread>
}) => {
  const projectId = project.id
  const result = useAtomValue(worktreesAtom(projectId))
  const refresh = useAtomRefresh(worktreesAtom(projectId))
  const inspected = useAtomValue(statesAtom(projectId))
  const ports = usePorts(projectId)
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
  if (!AsyncResult.isSuccess(result)) return <span className="text-muted">Loading…</span>
  const worktrees = result.value
  const states = AsyncResult.isSuccess(inspected) ? inspected.value : new Map<string, WorktreeState | null>()
  const looking = AsyncResult.isInitial(inspected) || inspected.waiting
  const chatsIn = (path: string) => threads.filter(({ worktree }) => (worktree?.path ?? project.path) === path)
  const isBusy = (path: string) => chatsIn(path).some(({ state }) => isActive(state))
  /** Why it can't go without a second thought, or null. */
  const keptFor = ({ fixed, path }: ListedWorktree) => {
    if (fixed) return FIXED[fixed]
    if (isBusy(path)) return 'A chat is working here'
    const state = states.get(path)
    return state && isLossless(state.loss) ? null : 'Has work that is nowhere else'
  }
  const chosen = worktrees.filter((it) => ticked?.has(it.path) && keptFor(it) === null)

  const remove = (which: ReadonlyArray<ListedWorktree>, known: ReadonlyMap<string, WorktreeState | null>): Call => {
    const wanted = which.flatMap((worktree) => {
      const state = known.get(worktree.path)
      return state ? [{ worktree, state, chats: chatsIn(worktree.path).map(({ id }) => id) }] : []
    })
    return Effect.fnUntraced(function* (client) {
      const paths = wanted.map(({ worktree }) => worktree.path)
      const problems = yield* removeWorktrees(client, projectId, wanted, {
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
      (path === project.path
        ? client('CreateThread', { projectId })
        : client('CreateThreadIn', { projectId, path })
      ).pipe(Effect.tap((created) => Effect.sync(() => setOpened(created.id)))),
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
            <button type="button" className={LINK} aria-pressed={sizes} onClick={() => setSizes(!sizes)}>
              {sizes ? 'Hide sizes' : 'Show sizes'}
            </button>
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
          const chats = chatsIn(path).length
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
                <span className="w-9 text-right" title="Since the last commit">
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
                      title={fixed ? FIXED[fixed] : isBusy(path) ? 'A chat is working here' : undefined}
                      disabled={fixed !== null || isBusy(path) || removing !== null}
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

/** Saves when the user leaves it, or on Enter. */
export const SavedInput = (props: {
  readonly label: string
  readonly placeholder: string
  readonly value: string
  readonly onSave: (text: string) => Promise<void>
}) => (
  <input
    key={props.value}
    aria-label={props.label}
    placeholder={props.placeholder}
    spellCheck={false}
    defaultValue={props.value}
    className="w-full rounded border border-line bg-panel px-2 py-1 font-mono text-xs"
    onKeyDown={({ currentTarget, key, nativeEvent }) => {
      if (key === 'Enter' && !nativeEvent.isComposing) currentTarget.blur()
    }}
    onBlur={({ target }) => {
      if (target.value.trim() !== props.value) void props.onSave(target.value)
    }}
  />
)

/** The command that prepares every new worktree of a project. Only the user sets it, never the repo. */
export const SetupCommand = ({ projectId }: { readonly projectId: ProjectId }) => {
  const saved = useAtomValue(setupAtom(projectId))
  const refresh = useAtomRefresh(setupAtom(projectId))
  const call = useCall()
  if (!AsyncResult.isSuccess(saved)) return null
  return (
    <SavedInput
      label="Setup command"
      placeholder="Runs in every new worktree, such as pnpm install"
      value={saved.value ?? ''}
      onSave={async (command) => {
        if (await call((client) => client('SetSetup', { projectId, command }))) refresh()
      }}
    />
  )
}

/** How the branches for a project's tickets are named. */
export const BranchPattern = ({ projectId }: { readonly projectId: ProjectId }) => {
  const saved = useAtomValue(branchPatternAtom(projectId))
  const refresh = useAtomRefresh(branchPatternAtom(projectId))
  const call = useCall()
  if (!AsyncResult.isSuccess(saved)) return null
  return (
    <SavedInput
      label="Ticket branches"
      placeholder={`${BRANCH_PATTERN}, or {{ticket}} in small letters`}
      value={saved.value ?? ''}
      onSave={async (pattern) => {
        if (await call((client) => client('SetBranchPattern', { projectId, pattern }))) refresh()
      }}
    />
  )
}
