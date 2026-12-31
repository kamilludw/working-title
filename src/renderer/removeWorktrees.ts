import { Effect, Option, Stream } from 'effect'
import { AsyncResult, type AtomRegistry } from 'effect/reactivity'
import type { ProjectId, Thread, ThreadId } from '../shared/domain.ts'
import { isAhead } from '../shared/limits.ts'
import type { ListedWorktree, Loss, WorktreeState } from '../shared/rpc/worktrees.ts'
import { type Backend, workspaceAtom } from './backend.ts'
import { nameOwn } from './clearing.ts'
import { forgetFiles, unsavedOnlyIn } from './files/state.ts'
import { nameOf } from './worktrees.ts'

export const NOTHING_LOST: Loss = { files: 0, commits: 0, repositories: 0 }

/** A worktree as the user has seen it, and the chats that work there. */
export interface Unwanted {
  readonly worktree: Pick<ListedWorktree, 'path' | 'branch'>
  readonly state: WorktreeState
  readonly chats: ReadonlyArray<ThreadId>
}

/** Asks the user, and then removes them. Null when the user keeps them, or else what went wrong. */
export const removeWorktrees = Effect.fnUntraced(function* (
  client: Backend['Service'],
  registry: AtomRegistry.AtomRegistry,
  projectId: ProjectId,
  unwanted: ReadonlyArray<Unwanted>,
  {
    finishing = null,
    onRemove = () => {},
  }: {
    /** The title of the chat that is put away with its worktree. */
    readonly finishing?: string | null
    /** Runs before each one. */
    readonly onRemove?: (index: number) => void
  } = {},
) {
  const open = Option.getOrElse(yield* Stream.runHead(client('WatchTerminals', undefined)), () => [])
  const waiting = Option.getOrElse(yield* Stream.runHead(client('WatchFollowUps', undefined)), () => [])
  const lookouts = Option.getOrElse(yield* Stream.runHead(client('WatchLookouts', undefined)), () => [])
  const workspace = registry.get(workspaceAtom)
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
  const waking = threads.filter(({ timer }) => isAhead(timer, Date.now()))
  const answer = yield* Effect.promise(() =>
    window.bridge.confirmRemoveWorktrees(
      unwanted.map(({ chats, state, worktree: { branch, path } }) => ({
        name: nameOf(path),
        mergedBranch: state.merged ? branch : null,
        ...state.loss,
        unsaved: unsavedOnlyIn(registry, [path], []).length,
        chats: chats.length,
        followUps: waiting.filter(({ threadId }) => chats.includes(threadId)).length,
        lookouts: lookouts.filter(
          ({ next, stays, threadId }) => next !== null && (stays ? stays.worktree === path : chats.includes(threadId)),
        ).length,
        timers: waking.filter(({ id }) => chats.includes(id)).length,
        terminals: open.filter(({ root }) => root === path).length,
        ignored: nameOwn(state.ignored ?? []),
      })),
      finishing === null ? { _tag: 'Remove' } : { _tag: 'Finish', title: finishing },
    ),
  )
  if (answer === null) return null
  const problems: Array<string> = []
  for (const [index, { state, worktree }] of unwanted.entries()) {
    onRemove(index)
    yield* client('RemoveWorktree', {
      projectId,
      path: worktree.path,
      losing: state.loss,
      deleteBranch: answer.deleteBranches && state.merged,
    }).pipe(
      // Or it would come back in a new worktree of the same name.
      Effect.tap(() => Effect.sync(() => forgetFiles(registry, [worktree.path], []))),
      Effect.catch(({ message }) => Effect.sync(() => problems.push(`${nameOf(worktree.path)}: ${message}`))),
    )
  }
  return problems
})

/** How a worktree is right now. Fails when that can't be told, as then nobody knows what would be lost. */
export const inspectWorktree = (client: Backend['Service'], projectId: ProjectId, path: string) =>
  client('InspectWorktrees', { projectId, path }).pipe(
    Stream.runHead,
    Effect.flatMap((found) => {
      const state = Option.getOrNull(found)?.state
      return state ? Effect.succeed(state) : Effect.fail({ message: `${path} can’t be read, so it stays.` })
    }),
  )

/** Offers to remove the worktrees of threads that were put away. */
export const offerRemoval = Effect.fnUntraced(function* (
  client: Backend['Service'],
  registry: AtomRegistry.AtomRegistry,
  gone: ReadonlyArray<Thread>,
) {
  const [first] = gone
  const paths = new Set(gone.flatMap(({ worktree }) => worktree?.path ?? []))
  if (!first || paths.size === 0) return
  const { projectId } = first
  const listed = yield* client('ListWorktrees', { projectId })
  const { threads } = AsyncResult.getOrElse(registry.get(workspaceAtom), () => ({ threads: [] }))
  // A fork without a worktree of its own works in that of the chat it came from.
  const isUsed = (path: string) =>
    threads.some((it) => it.worktree?.path === path && !it.archived && !gone.some(({ id }) => id === it.id))
  const unwanted = yield* Effect.forEach(
    listed.filter((it) => paths.has(it.path) && !it.gone && it.fixed === null && !isUsed(it.path)),
    (worktree) =>
      Effect.map(inspectWorktree(client, projectId, worktree.path), (state) => ({
        worktree,
        state,
        chats: threads.filter((it) => it.worktree?.path === worktree.path).map(({ id }) => id),
      })),
  )
  if (unwanted.length === 0) return
  const problems = yield* removeWorktrees(client, registry, projectId, unwanted)
  if (problems && problems.length > 0) return yield* Effect.fail({ message: problems.join('\n') })
})
