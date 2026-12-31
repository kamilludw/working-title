import { RegistryContext } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { AsyncResult, Atom, type AtomRegistry } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import type { ProjectId } from '../shared/domain.ts'
import type { ListedWorktree, WorktreeState } from '../shared/rpc/worktrees.ts'
import { type Backend, send, workspaceAtom } from './backend.ts'
import { type Ahead, type Clearing, chatsToArchive, clearingKey, isTextOf, lately, OFF, whatIsDue } from './clearing.ts'
import { forgetFiles, unsavedOnlyIn } from './files/state.ts'
import { leavingAtom } from './leavingChats.ts'
import { NOTHING_LOST } from './removeWorktrees.ts'
import { saved } from './saved.ts'
import { comparedAtom, groupAtom } from './startAtoms.ts'
import { keptKeys } from './storage.ts'
import { openedThreadAtom } from './ui.ts'
import { makingsAtom, nameOf, worktreesAtom } from './worktrees.ts'

type Client = Backend['Service']
type Registry = AtomRegistry.AtomRegistry

/** Whether the merged worktrees of a project clear themselves away, and which ones did. */
export const clearingAtom = Atom.family((id: ProjectId) => saved<Clearing>(clearingKey(id), OFF))
/** Whether one of them goes right now, or is being looked for. */
export const isClearingAtom = Atom.make(false).pipe(Atom.keepAlive)

const readAhead = Effect.fnUntraced(function* (client: Client, registry: Registry) {
  const first = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
    Effect.flatMap(Stream.runHead(stream), (found) =>
      Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail({ message: 'No answer.' }),
    )
  const [followUps, lookouts, terminals, forks, groups, secondAnswers, setAside] = yield* Effect.all([
    first(client('WatchFollowUps', undefined)),
    first(client('WatchLookouts', undefined)),
    first(client('WatchTerminals', undefined)),
    first(client('WatchForks', undefined)),
    first(client('WatchGroups', undefined)),
    first(client('WatchSecondAnswers', undefined)),
    first(client('WatchSetAside', undefined)),
  ])
  const opened = registry.get(openedThreadAtom)
  const beside = opened && registry.get(comparedAtom) === opened.id ? registry.get(groupAtom(opened.id)) : null
  const keys = keptKeys()
  return {
    ...{ followUps, lookouts, terminals, forks, groups, secondAnswers, setAside },
    onScreen: [...(opened ? [opened.id] : []), ...(beside ?? []).map(({ id }) => id)],
    hasUnsent: (id) => keys.some((key) => isTextOf(id, key)),
  } satisfies Ahead
})

/** The chats to archive with a worktree, as things are right now. Null when it has to stay. */
const look = Effect.fnUntraced(function* (
  client: Client,
  registry: Registry,
  worktree: ListedWorktree,
  state: WorktreeState | null,
) {
  const ahead = yield* readAhead(client, registry)
  const [workspace, makings] = [registry.get(workspaceAtom), registry.get(makingsAtom)]
  // A chat that was just deleted can still come back, and nobody sees where it works.
  if (!AsyncResult.isSuccess(workspace) || makings === null || registry.get(leavingAtom).length > 0) return null
  const known = {
    all: workspace.value,
    making: makings.flatMap(({ path }) => path ?? []),
    state,
    hasUnsaved: unsavedOnlyIn(registry, [worktree.path], []).length > 0,
  }
  return chatsToArchive(worktree, known, ahead)
})

export interface Leftover {
  readonly worktree: ListedWorktree
  readonly state: WorktreeState
  readonly chats: number
}
/** Those that this window knows no reason to keep. The backend has yet to look at them. */
const findLeftovers = Effect.fnUntraced(function* (client: Client, registry: Registry, projectId: ProjectId) {
  const worktrees = yield* client('ListWorktrees', { projectId })
  const states = new Map(
    (yield* Stream.runCollect(client('InspectWorktrees', { projectId, path: null }))).map(({ path, state }) => [
      path,
      state,
    ]),
  )
  const found: Array<Leftover> = []
  for (const worktree of worktrees) {
    const state = states.get(worktree.path)
    if (!state?.merged) continue
    const chats = yield* look(client, registry, worktree, state)
    if (chats !== null) found.push({ worktree, state, chats: chats.length })
  }
  return found
})

/** Notes that one went, and archives its chats. Not when the user came back to any of it while it went. */
const noteGone = Effect.fnUntraced(function* (
  client: Client,
  registry: Registry,
  projectId: ProjectId,
  { state, worktree }: Pick<Leftover, 'state' | 'worktree'>,
) {
  const chats = yield* Effect.orElseSucceed(look(client, registry, worktree, state), () => null)
  if (chats !== null) {
    forgetFiles(registry, [worktree.path], [])
    for (const threadId of chats) yield* Effect.ignore(client('ArchiveThread', { threadId, on: true }))
  }
  registry.update(clearingAtom(projectId), (clearing) => ({
    ...clearing,
    cleared: [{ name: nameOf(worktree.path), at: Date.now() }, ...lately(clearing, Date.now())],
    going: null,
  }))
})

/** No removal takes longer, in milliseconds. */
const HOUR = 60 * 60_000
/** Catches up on one that was going when the window closed. The backend may still be at it. */
const catchUp = Effect.fnUntraced(function* (client: Client, registry: Registry, projectId: ProjectId) {
  const { going } = registry.get(clearingAtom(projectId))
  if (going === null) return
  const listed = yield* client('ListWorktrees', { projectId })
  if (!listed.some(({ path }) => path === going.worktree.path)) yield* noteGone(client, registry, projectId, going)
  else if (Date.now() - going.at > HOUR)
    registry.update(clearingAtom(projectId), (clearing) => ({ ...clearing, going: null }))
})

/** Removes those that still may go. One that can't, or of which that can't be told, stays without a word. */
const clear = Effect.fnUntraced(function* (
  client: Client,
  registry: Registry,
  projectId: ProjectId,
  leftovers: ReadonlyArray<Leftover>,
) {
  for (const { state, worktree } of leftovers) {
    const { path } = worktree
    yield* Effect.gen(function* () {
      const chats = yield* look(client, registry, worktree, state)
      if (chats === null || !registry.get(clearingAtom(projectId)).on) return
      const setGoing = (going: Clearing['going']) =>
        registry.update(clearingAtom(projectId), (clearing) => ({ ...clearing, going }))
      setGoing({ worktree, state, at: Date.now() })
      yield* client('RemoveWorktree', {
        ...{ projectId, path, losing: NOTHING_LOST, deleteBranch: false, unwatched: true },
      }).pipe(
        Effect.andThen(noteGone(client, registry, projectId, { worktree, state })),
        // Any other failure says nothing of the folder: the connection ends first when the app quits.
        Effect.catchTag('Rejected', () => Effect.sync(() => setGoing(null))),
      )
    }).pipe(Effect.ignore)
  }
  registry.refresh(worktreesAtom(projectId))
})

/** One at a time: two rounds would ask and remove at once. */
const alone = <A, E, R>(registry: Registry, work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    if (registry.get(isClearingAtom)) return Effect.void
    registry.set(isClearingAtom, true)
    return Effect.ensuring(
      Effect.asVoid(work),
      Effect.sync(() => registry.set(isClearingAtom, false)),
    )
  })

/** Asks about those that would go at once, and switches it on when the user agrees or there are none. */
export const startClearing = (client: Client, registry: Registry, projectId: ProjectId) =>
  alone(
    registry,
    Effect.gen(function* () {
      const found = yield* findLeftovers(client, registry, projectId)
      const why = yield* Effect.forEach(found, ({ worktree: { path } }) =>
        Effect.orElseSucceed(client('WhyStays', { projectId, path }), () => 'It can’t be told.'),
      )
      const going = found.filter((_, at) => why[at] === null)
      if (going.length > 0) {
        const answer = yield* Effect.promise(() =>
          window.bridge.confirmRemoveWorktrees(
            going.map(({ chats, worktree: { path } }) => ({
              ...{ name: nameOf(path), mergedBranch: null, ...NOTHING_LOST, unsaved: 0, chats },
              ...{ followUps: 0, lookouts: 0, timers: 0, terminals: 0, ignored: '' },
            })),
            { _tag: 'ClearAway' },
          ),
        )
        if (answer === null) return
      }
      registry.update(clearingAtom(projectId), (clearing) => ({ ...clearing, on: true, last: Date.now() }))
      yield* clear(client, registry, projectId, going)
    }),
  )

/** Clears a project's away once a day has passed since it last looked. */
export const clearIfDue = Effect.fnUntraced(function* (client: Client, registry: Registry, projectId: ProjectId) {
  // Another round may be under way. That is not a look at this one.
  if (registry.get(isClearingAtom)) return
  yield* Effect.ignore(alone(registry, catchUp(client, registry, projectId)))
  const due = whatIsDue(registry.get(clearingAtom(projectId)), Date.now())
  if (due === 'nothing' || registry.get(isClearingAtom)) return
  registry.update(clearingAtom(projectId), (clearing) => ({ ...clearing, last: Date.now() }))
  if (due === 'note') return
  yield* alone(
    registry,
    Effect.flatMap(findLeftovers(client, registry, projectId), (found) => clear(client, registry, projectId, found)),
  ).pipe(Effect.ignore)
})

export const useClearing = () => {
  const registry = useContext(RegistryContext)
  useEffect(() => {
    const look = () => {
      const workspace = registry.get(workspaceAtom)
      if (!AsyncResult.isSuccess(workspace)) return
      const { projects } = workspace.value
      // Not `useCall`: nobody asked for it, so it has nothing to say.
      void send(registry, (client) =>
        Effect.forEach(projects, ({ id }) => clearIfDue(client, registry, id), { discard: true }),
      )
    }
    const timer = setInterval(look, 60_000)
    return () => clearInterval(timer)
  }, [registry])
}
