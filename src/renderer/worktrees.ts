import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import {
  type Folders,
  type Head,
  type ListedWorktree,
  lastBranch,
  type WorktreeState,
} from '../shared/rpc/worktrees.ts'
import { ticketIn } from '../shared/ticket.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { shownProjects } from './chats.ts'

const foldersAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFolders', undefined)))))
  .pipe(Atom.keepAlive)
const from = <A>(pick: (folders: Folders) => A | undefined) =>
  Atom.make((get) => {
    const folders = get(foldersAtom)
    return AsyncResult.isSuccess(folders) ? (pick(folders.value) ?? null) : null
  })

/** What the folder of a project or thread has checked out, as it is now. Null when not known yet. */
export const headAtom = Atom.family((path: string | null) => from<Head>(({ heads }) => heads[path ?? '']))
/** The worktrees that are being made. */
export const makingsAtom = from(({ making }) => making)
/** The worktree that is being made for a thread. */
export const makingAtom = Atom.family((id: ThreadId) => from(({ making }) => making.find((it) => it.threadId === id)))

/** The branches of all chats that have, or had, a worktree. */
export const branchesOfChatsAtom = Atom.make((get): ReadonlyMap<string, string> => {
  const workspace = get(workspaceAtom)
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
  return new Map(
    threads.flatMap(({ id, worktree }) => {
      const branch = worktree && lastBranch(get(headAtom(worktree.path)), worktree.branch)
      return branch === null ? [] : [[id, branch] as const]
    }),
  )
})

/** Read anew each time it is shown, as they are also made outside the app. */
export const worktreesAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('ListWorktrees', { projectId }).pipe(Atom.setIdleTTL(0)),
)
/**
 * Those of all projects that no chat works in, archived ones included, or is going to. A project that can't be read
 * has none.
 */
export const unusedWorktreesAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  if (!AsyncResult.isSuccess(workspace)) return []
  const { projects, threads } = workspace.value
  const taken = new Set([
    ...projects.map(({ path }) => path),
    ...threads.flatMap(({ worktree }) => worktree?.path ?? []),
  ])
  // By branch: the folder is only known once it is checked out.
  const unfinished = new Set(get(makingsAtom)?.map(({ branch }) => branch))
  return shownProjects(projects, threads).flatMap((project) =>
    AsyncResult.getOrElse(get(worktreesAtom(project.id)), () => [])
      // Two projects can be in one repo.
      .filter(
        ({ branch, gone, path }) =>
          !gone && !(branch !== null && unfinished.has(branch)) && !taken.has(path) && taken.add(path),
      )
      .map((worktree) => ({ project, worktree })),
  )
}).pipe(Atom.setIdleTTL(0))
/** Whether some of those are still being read. */
export const readsWorktreesAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  if (!AsyncResult.isSuccess(workspace)) return true
  const { projects, threads } = workspace.value
  return shownProjects(projects, threads).some(({ id }) => AsyncResult.isInitial(get(worktreesAtom(id))))
}).pipe(Atom.setIdleTTL(0))
/** By path, null for one that can't be read. Grows until all are known. */
export const statesAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(
    Stream.unwrap(Backend.use((client) => Effect.succeed(client('InspectWorktrees', { projectId, path: null })))).pipe(
      Stream.scan(
        (): ReadonlyMap<string, WorktreeState | null> => new Map(),
        (all, { path, state }) => new Map(all).set(path, state),
      ),
    ),
  ),
)
export const setupAtom = Atom.family((projectId: ProjectId) => Backend.query('ReadSetup', { projectId }))

export { nameOf } from './files/tabs.ts'

const bare = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')
/** As much of a long branch as tells which one it is. */
const TELLING = 24
/**
 * Whether the name of a folder only repeats its branch. Those that the app makes have the project's name and then the
 * ticket, or else the branch, cut off when it is long.
 */
export const repeatsBranch = (folder: string, branch: string) => {
  const [whole, ticket] = [bare(branch), bare(ticketIn(branch) ?? '')]
  const parts = folder.split(/[^A-Za-z0-9]+/)
  return parts.some((_, at) => {
    const name = bare(parts.slice(at).join(''))
    if (name === '') return false
    return name === whole || name === ticket || (name.length >= TELLING && whole.startsWith(name))
  })
}
export const branchOf = ({ branch, commit, rebasing }: Pick<ListedWorktree, 'branch' | 'commit' | 'rebasing'>) =>
  branch ?? rebasing ?? commit.slice(0, 7)
