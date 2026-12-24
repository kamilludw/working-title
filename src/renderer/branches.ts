import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { isActive, type Place, type Workspace } from '../shared/domain.ts'
import type { BranchAction, WayBack } from '../shared/rpc/branches.ts'
import type { Commit, Repository } from '../shared/rpc/git.ts'
import type { Discarded } from '../shared/rpc/parts.ts'
import { Backend, workspaceAtom } from './backend.ts'

/** The branches of the repo, as they are when they are first needed. */
export const branchesAtom = Atom.family((place: Place) =>
  Backend.runtime.atom(Backend.use((client) => client('ListBranches', { place }))),
)
/** What pushing and committing change. */
type Position = Pick<Repository, 'commit' | 'upstream'>
const laterOf = Atom.family((place: Place) =>
  Atom.family((key: string) => {
    const [{ commit: tip }, commit]: [Position, Commit] = JSON.parse(key)
    return Backend.runtime.atom(
      Backend.use((client) => (tip === null ? Effect.succeed(null) : client('CountLater', { place, tip, commit }))),
    )
  }),
)
/** What the branch has after a commit. Null when it doesn't have that. */
export const laterAtom = (place: Place, { commit: tip, upstream }: Position, commit: Commit) =>
  laterOf(place)(JSON.stringify([{ commit: tip, upstream }, commit]))
const unpushedOf = Atom.family((place: Place) =>
  Atom.family((key: string) => {
    const { commit: tip }: Position = JSON.parse(key)
    return Backend.runtime.atom(
      Backend.use((client) => (tip === null ? Effect.succeed([]) : client('ListUnpushed', { place, tip }))),
    )
  }),
)
/** The last commits of the branch that can still be joined. */
export const unpushedAtom = (place: Place, { commit, upstream }: Position) =>
  unpushedOf(place)(JSON.stringify({ commit, upstream }))

/** The oldest of the last commits that are being joined. Null while that isn't being done. */
export const squashingAtom = Atom.family((_: Place) => Atom.make<Commit | null>(null).pipe(Atom.keepAlive))

/** The last step that can be taken back, and what it was. */
export type Undo = { readonly text: string } & (
  | { readonly way: WayBack }
  | { readonly discarded: Discarded; readonly lines: number }
)
export const undoAtom = Atom.family((_: Place) => Atom.make<Undo | null>(null).pipe(Atom.keepAlive))
/** What git didn't do, because it would have to overwrite these files. */
export const blockedAtom = Atom.family((_: Place) =>
  Atom.make<{
    readonly action: Extract<BranchAction, { _tag: 'Switch' | 'NewBranch' }>
    readonly paths: ReadonlyArray<string>
  } | null>(null).pipe(Atom.keepAlive),
)

/** What the panel says while it happens. */
export const BRANCH_DOING: Readonly<Record<BranchAction['_tag'], string>> = {
  Switch: 'Switching',
  NewBranch: 'Making the branch',
  RenameBranch: 'Renaming',
  DeleteBranch: 'Deleting',
  ForcePush: 'Pushing',
  Revert: 'Reverting',
  CherryPick: 'Picking',
  Reset: 'Resetting',
  Squash: 'Squashing',
  GoBack: 'Undoing',
}
export const isBranchAction = (action: { readonly _tag: string }): action is BranchAction => action._tag in BRANCH_DOING

const short = (commit: Commit) => commit.slice(0, 7)
const didOf = (action: BranchAction, way: WayBack) => {
  switch (action._tag) {
    case 'DeleteBranch':
      return `Deleted ${action.name}`
    case 'ForcePush':
      return `Force pushed ${action.branch}`
    case 'Revert':
      return `Reverted ${short(action.commit)}`
    case 'CherryPick':
      return `Picked ${short(action.commit)}`
    case 'Reset':
      return `Reset to ${short(action.commit)}`
    case 'Squash':
      return 'Squashed'
    default:
      return way._tag === 'Loose' ? `Left ${short(way.commit)}, which no branch has` : ''
  }
}

/** What git prints while it runs. What came of it is remembered for the panel. */
export const runBranchAction = (place: Place, action: BranchAction, get: Atom.FnContext) => {
  get.set(blockedAtom(place), null)
  return Stream.unwrap(Backend.use((client) => Effect.succeed(client('RunBranchAction', { place, action })))).pipe(
    Stream.map((event) => {
      if (event._tag === 'Said') return event.text
      if (event._tag === 'Blocked') {
        if (action._tag === 'Switch' || action._tag === 'NewBranch')
          get.set(blockedAtom(place), { action, paths: event.paths })
        return ''
      }
      // Without a way back of its own, what was done before can still be taken back.
      if (event.way !== null) get.set(undoAtom(place), { text: didOf(action, event.way), way: event.way })
      else if (action._tag === 'GoBack') get.set(undoAtom(place), null)
      if (action._tag === 'Squash') get.set(squashingAtom(place), null)
      return ''
    }),
  )
}

const folderIn = ({ projects, threads }: Workspace, { projectId, threadId }: Place) =>
  threads.find(({ id }) => id === threadId)?.worktree?.path ?? projects.find(({ id }) => id === projectId)?.path

/** Whether it may go on: not when an agent works in the same folder, unless the user agrees. */
export const useUndisturbed = (place: Place) => {
  const result = useAtomValue(workspaceAtom)
  return async () => {
    if (!AsyncResult.isSuccess(result)) return true
    const workspace = result.value
    const folder = folderIn(workspace, place)
    const isWorking = workspace.threads.some(
      ({ id, projectId, state }) => isActive(state) && folderIn(workspace, { projectId, threadId: id }) === folder,
    )
    return !isWorking || window.bridge.confirmGit({ _tag: 'Working' })
  }
}

/** The step that can be taken back now: only the last one, and only while the branch is still where that left it. */
export const useUndo = (place: Place, { branch, commit }: Pick<Repository, 'branch' | 'commit'>) => {
  const undo = useAtomValue(undoAtom(place))
  const set = useAtomSet(undoAtom(place))
  const way = undo !== null && 'way' in undo && undo.way._tag === 'Tip' ? undo.way : null
  const isPast = way !== null && (way.from !== commit || way.branch !== branch)
  return [isPast ? null : undo, set] as const
}
