import { Effect, Semaphore, Stream } from 'effect'
import { askedAt, type Place, type Thread, type ThreadId } from '../../shared/domain.ts'
import { totalOf } from '../../shared/rpc/git.ts'
import { type Activity, OverviewRpc } from '../../shared/rpc/overview.ts'
import { branchIn } from '../../shared/rpc/worktrees.ts'
import { Exec } from '../Exec.ts'
import { readChanges } from '../git/changes.ts'
import { makeGitHub } from '../github/handlers.ts'
import { Store } from '../Store.ts'
import { Threads } from '../Threads.ts'
import { readHead } from '../worktrees/head.ts'
import { activityOf } from './activity.ts'
import { makeNoteNews } from './pullRequestNews.ts'

/** What answers `OverviewRpc`. */
export const overviewHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const store = yield* Store
  const exec = yield* Exec
  const run = Effect.provideService(Exec, exec)
  const gitHub = makeGitHub()
  const noteNews = yield* makeNoteNews
  /** Agents need the disk too. */
  const comparing = yield* Semaphore.make(3)

  const read = Effect.fnUntraced(function* (id: ThreadId) {
    const thread = yield* threads.findThread(id)
    const transcript = yield* threads.peek(id)
    if (transcript) return activityOf(thread, transcript)
    // The card has all that is asked, wherever that is.
    const items = yield* askedAt(thread.state) === null ? store.lastWord(id) : store.items(id)
    return activityOf(thread, { items, approvals: [] })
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
        return changes._tag === 'NoRepository' ? null : totalOf(changes.groups)
      }).pipe(run, comparing.withPermit),

    ReadBranchPullRequests: ({ places }) =>
      Effect.gen(function* () {
        const branches = yield* Effect.forEach(
          places,
          Effect.fnUntraced(
            function* (place: Place) {
              const { path } = yield* threads.findProject(place.projectId)
              const folder = yield* threads.folderOf(place)
              const branch = branchIn(yield* readHead(folder))
              return branch === null ? [] : [{ projectId: place.projectId, cwd: path, branch }]
              // There is nothing to show for a chat or folder that is gone.
            },
            Effect.orElseSucceed(() => []),
          ),
          { concurrency: 16 },
        )
        const answer = yield* gitHub.ofBranches(branches.flat())
        // The answer is the same when that can't be saved.
        yield* Effect.ignoreCause(noteNews(answer.found), { log: 'Error' })
        return answer
      }).pipe(run),
  })
})
