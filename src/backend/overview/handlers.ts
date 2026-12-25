import { Effect, Semaphore, Stream } from 'effect'
import type { Place, Thread, ThreadId } from '../../shared/domain.ts'
import { type Activity, OverviewRpc } from '../../shared/rpc/overview.ts'
import { branchIn } from '../../shared/rpc/worktrees.ts'
import { Exec } from '../Exec.ts'
import { readChanges } from '../git/changes.ts'
import { makeGitHub } from '../github/handlers.ts'
import { Store } from '../Store.ts'
import { Threads } from '../Threads.ts'
import { readHead } from '../worktrees/head.ts'
import { activityOf } from './activity.ts'

/** What answers `OverviewRpc`. */
export const overviewHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const store = yield* Store
  const exec = yield* Exec
  const run = Effect.provideService(Exec, exec)
  const gitHub = makeGitHub()
  /** Agents need the disk too. */
  const comparing = yield* Semaphore.make(3)

  const read = Effect.fnUntraced(function* (id: ThreadId) {
    const thread = yield* threads.findThread(id)
    const transcript = yield* threads.peek(id)
    return activityOf(thread, transcript ?? { items: yield* store.lastWord(id), approvals: [], wokenAt: null })
  })
  const readAll = (ids: Iterable<ThreadId>) =>
    Effect.forEach(new Set(ids), (id) => Effect.catch(read(id), () => Effect.succeed(null))).pipe(
      Effect.map((all) => all.filter((activity): activity is Activity => activity !== null)),
    )

  return OverviewRpc.of({
    WatchActivity: () =>
      Stream.suspend(() => {
        const told = new Map<ThreadId, Thread['state']>()
        const inOtherState = threads.workspace.pipe(
          Stream.map((workspace) =>
            workspace.threads.flatMap(({ archived, id, state }) => {
              if (archived || told.get(id) === state) return []
              told.set(id, state)
              return [id]
            }),
          ),
        )
        // An agent can take many steps in a second. Nobody can read that fast.
        const steps = threads.touched.pipe(Stream.groupedWithin(1_000, '250 millis'))
        return Stream.merge(steps, inOtherState).pipe(
          Stream.filter((ids) => ids.length > 0),
          Stream.mapEffect(readAll),
        )
      }),

    ReadDiffTotals: ({ place }) =>
      Effect.gen(function* () {
        const folder = yield* threads.folderOf(place)
        const thread = place.threadId === null ? null : yield* threads.findThread(place.threadId)
        const changes = yield* readChanges(folder, thread?.worktree?.base ?? null, 'branch')
        if (changes._tag === 'NoRepository') return null
        const files = changes.groups.flatMap((group) => group.files)
        const sum = (of: 'added' | 'removed') => files.reduce((all, { lines }) => all + (lines?.[of] ?? 0), 0)
        const unlisted = changes.groups.reduce((all, group) => all + group.unlisted, 0)
        return { files: files.length + unlisted, added: sum('added'), removed: sum('removed') }
      }).pipe(run, comparing.withPermit),

    ReadBranchPullRequests: ({ places }) =>
      Effect.gen(function* () {
        const branches = yield* Effect.forEach(
          places,
          Effect.fnUntraced(
            function* (place: Place) {
              const { path } = yield* threads.findProject(place.projectId)
              const folder = yield* threads.folderOf(place)
              const branch = branchIn(yield* Effect.promise(() => readHead(folder)))
              return branch === null ? [] : [{ projectId: place.projectId, cwd: path, branch }]
              // There is nothing to show for a chat or folder that is gone.
            },
            Effect.orElseSucceed(() => []),
          ),
          { concurrency: 16 },
        )
        return yield* gitHub.ofBranches(branches.flat())
      }).pipe(run),
  })
})
