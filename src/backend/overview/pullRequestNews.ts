import { Effect, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { isActive, isChecking, ProjectId, type Thread } from '../../shared/domain.ts'
import { type BranchPullRequest, Standing, standingOf } from '../../shared/rpc/overview.ts'
import { branchIn } from '../../shared/rpc/worktrees.ts'
import { isLookingAfter } from '../care/CareStore.ts'
import { Threads } from '../Threads.ts'
import { readHead } from '../worktrees/head.ts'

const Seen = Schema.Struct({
  projectId: ProjectId,
  branch: Schema.String,
  number: Schema.Int,
  standing: Standing,
})
const decode = Schema.decodeUnknownEffect(Schema.Array(Seen))
const NEWS: ReadonlyArray<Standing> = ['green', 'red', 'merged']
const usedAt = ({ worked }: Thread) => worked && (worked.to ?? worked.from)

/** For who tells of a merge itself, so that it makes no chat unread as well. */
export const noteMerged = (sql: SqlClient.SqlClient, projectId: ProjectId, number: number) =>
  sql`UPDATE seen_pull_requests SET standing = 'merged' WHERE projectId = ${projectId} AND number = ${number}`.pipe(
    Effect.orDie,
  )

/** Makes the chat of a pull request unread when that turned green or red, or was merged, since anybody asked last. */
export const makeNoteNews = Effect.gen(function* () {
  const threads = yield* Threads
  const sql = yield* SqlClient.SqlClient
  const noting = yield* Semaphore.make(1)

  const chatsOn = Effect.fnUntraced(function* ({ branch, projectId }: BranchPullRequest) {
    const [workspace] = yield* threads.workspace.pipe(Stream.take(1), Stream.runCollect)
    const all = workspace?.threads.filter((thread) => thread.projectId === projectId && !thread.archived) ?? []
    return yield* Effect.filter(
      all,
      ({ id }) =>
        threads.folderOf({ projectId, threadId: id }).pipe(
          Effect.flatMap(readHead),
          Effect.map((head) => branchIn(head) === branch),
          // Its folder is gone.
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 16 },
    )
  })

  const tell = Effect.fnUntraced(function* (pullRequest: BranchPullRequest) {
    const chats = yield* chatsOn(pullRequest)
    // Beside any of them the icon shows it.
    if (chats.some(({ id }) => threads.isLookedAt(id))) return
    const [last] = chats.filter(({ worked }) => worked !== null).sort((a, b) => (usedAt(b) ?? 0) - (usedAt(a) ?? 0))
    if (!last || isActive(last.state) || isChecking(last.state)) return
    if (yield* isLookingAfter(sql, last.id, pullRequest.number)) return
    yield* Effect.ignore(threads.setUnread(last.id, false))
  })

  return Effect.fnUntraced(function* (found: ReadonlyArray<BranchPullRequest>) {
    const seen = yield* sql`SELECT * FROM seen_pull_requests`.pipe(Effect.flatMap(decode), Effect.orDie)
    for (const pullRequest of found) {
      // It may still turn out to have some, and then it was never green.
      if (pullRequest.conflicts === 'checking') continue
      const { branch, number, projectId } = pullRequest
      const standing = standingOf(pullRequest)
      const before = seen.find((it) => it.projectId === projectId && it.branch === branch)
      if (before?.number === number && before.standing === standing) continue
      yield* sql`INSERT INTO seen_pull_requests ${sql.insert({ projectId, branch, number, standing })}
        ON CONFLICT (projectId, branch) DO UPDATE SET number = ${number}, standing = ${standing}`.pipe(Effect.orDie)
      // The first sight is no news.
      if (before?.number === number && NEWS.includes(standing)) yield* tell(pullRequest)
    }
  }, noting.withPermit)
})
