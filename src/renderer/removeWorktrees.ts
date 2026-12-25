import { Effect, Option, Stream } from 'effect'
import { AsyncResult, type AtomRegistry } from 'effect/reactivity'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import { isAhead } from '../shared/limits.ts'
import type { ListedWorktree, WorktreeState } from '../shared/rpc/worktrees.ts'
import { type Backend, workspaceAtom } from './backend.ts'
import { bufferAtom, unsavedIn } from './files/state.ts'
import { nameOf } from './worktrees.ts'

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
  const workspace = registry.get(workspaceAtom)
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
  const waking = threads.filter(({ timer }) => isAhead(timer, Date.now()))
  const answer = yield* Effect.promise(() =>
    window.bridge.confirmRemoveWorktrees(
      unwanted.map(({ chats, state, worktree: { branch, path } }) => ({
        name: nameOf(path),
        mergedBranch: state.merged ? branch : null,
        ...state.loss,
        unsaved: unsavedIn(registry, path).length,
        chats: chats.length,
        followUps: waiting.filter(({ threadId }) => chats.includes(threadId)).length,
        timers: waking.filter(({ id }) => chats.includes(id)).length,
        terminals: open.filter(({ root }) => root === path).length,
      })),
      finishing,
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
      Effect.tap(() =>
        Effect.sync(() => {
          for (const path of unsavedIn(registry, worktree.path))
            registry.set(bufferAtom(`${worktree.path}/${path}`), null)
        }),
      ),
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
