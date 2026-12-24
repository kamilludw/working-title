import { Effect, Option, Stream } from 'effect'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import type { ListedWorktree, WorktreeState } from '../shared/rpc/worktrees.ts'
import type { Backend } from './backend.ts'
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
  projectId: ProjectId,
  unwanted: ReadonlyArray<Unwanted>,
  /** Runs before each one. */
  onRemove: (index: number) => void = () => {},
) {
  const open = Option.getOrElse(yield* Stream.runHead(client('WatchTerminals', undefined)), () => [])
  const answer = yield* Effect.promise(() =>
    window.bridge.confirmRemoveWorktrees(
      unwanted.map(({ chats, state, worktree: { branch, path } }) => ({
        name: nameOf(path),
        mergedBranch: state.merged ? branch : null,
        ...state.loss,
        chats: chats.length,
        terminals: open.filter(({ place }) => chats.some((id) => id === place.threadId)).length,
      })),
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
    }).pipe(Effect.catch(({ message }) => Effect.sync(() => problems.push(`${nameOf(worktree.path)}: ${message}`))))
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
