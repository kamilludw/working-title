import { Effect, Option, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { Place, Thread, ThreadId } from '../../shared/domain.ts'
import type { Activity, BranchPullRequests } from '../../shared/rpc/overview.ts'
import { branchIn } from '../../shared/rpc/worktrees.ts'
import { Backend, workspaceAtom } from '../backend.ts'
import { folderAtom } from '../files/state.ts'
import { placeOf } from '../ui.ts'
import { headAtom, makingsAtom } from '../worktrees.ts'
import { groupsOf, type Visit } from './groups.ts'

const activitiesAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchActivity', undefined)))).pipe(
    Stream.scan(
      (): ReadonlyMap<ThreadId, Activity> => new Map(),
      (all, changed) => new Map([...all, ...changed.map((activity) => [activity.threadId, activity] as const)]),
    ),
    // The seed.
    Stream.drop(1),
  ),
)

/** Null until it is known what the chats do: they would change places. */
export const overviewAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  const activities = get(activitiesAtom)
  if (!AsyncResult.isSuccess(workspace)) return null
  const { threads } = workspace.value
  if (AsyncResult.isInitial(activities) && threads.some(({ archived }) => !archived)) return null
  return groupsOf(
    threads,
    AsyncResult.getOrElse(activities, () => new Map()),
    new Set(get(makingsAtom)?.map(({ threadId }) => threadId)),
  )
})
/** Where the keys work. */
export const markedAtom = Atom.make<ThreadId | null>(null).pipe(Atom.keepAlive)
/** Whether the top of the page is on screen, where chats that need the user are. */
export const topAtom = Atom.make(false).pipe(Atom.keepAlive)
/** How the user left the page. */
export const visitAtom = Atom.make<Visit>({ chosen: false, leftAt: 0 }).pipe(Atom.keepAlive)

/** The folder of a chat. Chats in the same folder have the same place, so that it is only asked about once. */
export const folderOf = ({ id, projectId, worktree }: Thread) => placeOf(projectId, worktree === null ? null : id)

export const diffTotalsAtom = Atom.family((place: Place) =>
  Backend.runtime
    .atom((get) => {
      get(folderAtom(place))
      return Backend.use((client) => client('ReadDiffTotals', { place }))
    })
    // To have something to show at once when it is scrolled back.
    .pipe(Atom.setIdleTTL('10 minutes')),
)

/** The places of all branches, those that matter most first. */
const placesAtom = Atom.make((get) => {
  const byBranch = new Map<string, Place>()
  for (const { thread } of get(overviewAtom)?.flatMap(({ chats }) => chats) ?? []) {
    const place = folderOf(thread)
    const branch = branchIn(get(headAtom(get(folderAtom(place)))))
    const key = `${thread.projectId} ${branch}`
    if (branch !== null && !byBranch.has(key)) byBranch.set(key, place)
  }
  return byBranch
})
/** All of them, to notice when there is another. */
export const branchesAtom = Atom.make((get) => [...get(placesAtom).keys()].sort().join('\n'))

const NOTHING_FOUND: BranchPullRequests = { found: [], problems: [] }
/** Whoever shows it decides when to ask: it depends on nothing, so that GitHub is left alone while the page is closed. */
export const branchPullRequestsAtom = Backend.runtime
  .atom((get) => {
    const places = get.once(placesAtom)
    if (places.size === 0) {
      const before = Option.flatMap(get.self<AsyncResult.AsyncResult<Asked, unknown>>(), AsyncResult.value)
      // To show until the branches are known. Then it is time to ask again.
      return Effect.succeed({ ...Option.getOrElse(before, () => NOTHING_FOUND), branches: [] })
    }
    return Backend.use((client) => client('ReadBranchPullRequests', { places: [...places.values()] })).pipe(
      Effect.map((answer): Asked => ({ ...answer, branches: [...places.keys()] })),
    )
  })
  .pipe(Atom.keepAlive)
/** An answer, with the branches that it is about. */
type Asked = BranchPullRequests & { readonly branches: ReadonlyArray<string> }
