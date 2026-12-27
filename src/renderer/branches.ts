import { useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect } from 'react'
import { isActive, type Place } from '../shared/domain.ts'
import type { BranchAction, BranchEvent } from '../shared/rpc/branches.ts'
import type { Commit, Repository, WayBack } from '../shared/rpc/git.ts'
import type { Discarded } from '../shared/rpc/parts.ts'
import { tidyBranch } from '../shared/tidyBranch.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { folderAtom, folderIn, type PlaceIn, placeInAtom } from './files/state.ts'
import { editsAtom, NO_EDITS } from './pullRequestAtoms.ts'

/** The branches of the repo, as they are when they are first needed. */
export const branchesAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    get(folderAtom(place))
    return Backend.use((client) => client('ListBranches', { place }))
  }),
)
/** The branches as they are now, and until then those from the last time that somebody looked. */
export const useBranches = (place: Place) => {
  const atom = branchesAtom(place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  useEffect(() => {
    if (!AsyncResult.isInitial(result)) refresh()
  }, [atom])
  return result
}

/**
 * What can bring together a branch and its copy on the server that both went on, or null. An update would bring back
 * what was replaced here, and main is never forced.
 */
export const partingOf = ({ base, branch, stopped, upstream }: Repository) => {
  if (upstream === null || upstream.ahead === 0 || upstream.behind === 0 || stopped) return null
  const isOwn = upstream.from.replace(/^[^/]+\//, '') === branch
  const isBase = upstream.from === base?.from
  const parting = { from: upstream.from, update: isOwn ? !upstream.replaced : isBase, force: isOwn && !isBase }
  return parting.update || parting.force ? parting : null
}

/** What pushing and committing change. */
type Position = Pick<Repository, 'commit' | 'upstream'>
interface At {
  readonly place: Place
  readonly position: Position
}
const at = (place: Place, { commit, upstream }: Position): At => ({ place, position: { commit, upstream } })
const laterOf = Atom.family(({ commit, place, position: { commit: tip } }: At & { readonly commit: Commit }) =>
  Backend.runtime.atom(
    Backend.use((client) => (tip === null ? Effect.succeed(null) : client('CountLater', { place, tip, commit }))),
  ),
)
/** What the branch has after a commit. Null when it doesn't have that. */
export const laterAtom = (place: Place, position: Position, commit: Commit) =>
  laterOf({ ...at(place, position), commit })
const unpushedOf = Atom.family(({ place, position: { commit: tip } }: At) =>
  Backend.runtime.atom(
    Backend.use((client) => (tip === null ? Effect.succeed([]) : client('ListUnpushed', { place, tip }))),
  ),
)
/** The last commits of the branch that can still be joined. */
export const unpushedAtom = (place: Place, position: Position) => unpushedOf(at(place, position))

/** The last commits that are being joined, from the `oldest`. Null while that isn't being done. */
export const squashingAtom = Atom.family((_: Place) =>
  Atom.make<{
    readonly oldest: Commit
    /** What the user made of the message, which stays when they mark others. */
    readonly written: string | null
  } | null>(null).pipe(Atom.keepAlive),
)

/** The last step that can be taken back, and what it was. */
export type Undo = { readonly text: string } & (
  | { readonly way: WayBack }
  | { readonly discarded: Discarded; readonly lines: number }
)
export const undoAtom = Atom.family((_: PlaceIn) => Atom.make<Undo | null>(null).pipe(Atom.keepAlive))
/** What git didn't do, because it would have to overwrite these files. */
export const blockedAtom = Atom.family((_: PlaceIn) =>
  Atom.make<{
    readonly action: Extract<BranchAction, { _tag: 'Switch' | 'NewBranch' }>
    readonly paths: ReadonlyArray<string>
    readonly ignored: boolean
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

const short = (commit: Commit) => commit.slice(0, 7)
export const leftText = (commit: Commit) => `Left ${short(commit)}, which no branch has`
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
      return way._tag === 'Loose' ? leftText(way.commit) : ''
  }
}

/** What was typed for a new pull request goes along with a renamed branch, unless there is something for that name. */
const moveEdits = (place: Place, name: string, to: string, get: Atom.FnContext) => {
  const from = editsAtom({ place, branch: name })
  const into = editsAtom({ place, branch: tidyBranch(to) })
  const edits = get.registry.get(from)
  if (Object.keys(edits).length === 0 || Object.keys(get.registry.get(into)).length > 0) return
  get.set(into, edits)
  get.set(from, NO_EDITS)
}

/** Remembers for the panel what came of a step with a branch, which began at `here`. */
export const noteBranchEvent = (
  { action, here, place }: { readonly place: Place; readonly here: PlaceIn; readonly action: BranchAction },
  event: Exclude<BranchEvent, { _tag: 'Said' }>,
  get: Atom.FnContext,
) => {
  if (event._tag === 'Blocked') {
    if (action._tag === 'Switch' || action._tag === 'NewBranch')
      get.set(blockedAtom(here), { action, paths: event.paths, ignored: event.ignored })
    return
  }
  // Without a way back of its own, what was done before can still be taken back.
  if (event.way !== null) get.set(undoAtom(here), { text: didOf(action, event.way), way: event.way })
  else if (action._tag === 'GoBack') get.set(undoAtom(here), null)
  if (action._tag === 'Squash') get.set(squashingAtom(place), null)
  if (action._tag === 'RenameBranch') moveEdits(place, action.name, action.to, get)
}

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
  const here = undoAtom(useAtomValue(placeInAtom(place)))
  const undo = useAtomValue(here)
  const set = useAtomSet(here)
  const way = undo !== null && 'way' in undo && undo.way._tag === 'Tip' ? undo.way : null
  const isPast = way !== null && (way.from !== commit || way.branch !== branch)
  return [isPast ? null : undo, set] as const
}
