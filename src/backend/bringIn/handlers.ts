import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { Effect, Fiber, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import type { AccountId, ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import { Accounts } from '../Accounts.ts'
import { Drivers, type ProviderError } from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { isInside } from '../files/paths.ts'
import { Threads } from '../Threads.ts'
import { titleFrom } from '../title.ts'
import { defaultBranch, listWorktrees } from '../worktrees/repo.ts'
import { type Places, placeOf } from './places.ts'

const rejected = ({ message }: ProviderError) => new Rejected({ message })
/** Longer ones are somebody's first message. */
const LONGEST_TITLE = 60
const MOST = 500

const namesOf = async (path: string) => [...new Set([path, await realpath(path).catch(() => path)])]

/** Chats made of conversations that an agent had elsewhere: in a terminal, or in an app of its own. */
export const bringInHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const accounts = yield* Accounts
  const drivers = yield* Drivers
  const exec = yield* Exec
  const scope = yield* Effect.scope
  /** So that a second click doesn't make a second chat. */
  const bringing = yield* Semaphore.make(1)

  const taken = sql<{ id: string }>`SELECT providerThreadId AS id FROM threads WHERE providerThreadId IS NOT NULL
    UNION SELECT value ->> '$.providerThreadId' FROM threads, json_each(away)
    UNION SELECT conversation FROM brought_in`.pipe(
    Effect.map((rows) => new Set(rows.map(({ id }) => id))),
    Effect.orDie,
  )
  const worktreesOf = (path: string) =>
    listWorktrees(path, []).pipe(
      Effect.provideService(Exec, exec),
      Effect.map((all) => all.flatMap((worktree) => (worktree.gone ? [] : [worktree.path]))),
    )
  const find = Effect.fnUntraced(function* (projectId: ProjectId, accountId: AccountId) {
    const { path } = yield* threads.findProject(projectId)
    const account = yield* accounts.find(accountId)
    const own = yield* Effect.promise(() => namesOf(path))
    const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
    const others = yield* Effect.forEach(
      (workspace?.projects ?? []).filter(({ id }) => id !== projectId),
      Effect.fnUntraced(function* (project) {
        const names = yield* Effect.promise(() => namesOf(project.path))
        // The worktrees of one in here can be in here too.
        const isWithin = names.some((name) => own.some((folder) => isInside(folder, name)))
        if (!isWithin) return { names, worktrees: [] }
        // Its folder may be gone, which is no reason to find nothing here.
        return { names, worktrees: yield* Effect.orElseSucceed(worktreesOf(project.path), () => []) }
      }),
    )
    // Of a project in a subfolder, the repo's main folder is one too, which may be a project of its own.
    const projects = [...own, ...others.flatMap(({ names }) => names)]
    const worktrees = (yield* worktreesOf(path)).filter((worktree) => !projects.includes(worktree))
    const places: Places = {
      own,
      worktrees,
      others: others.flatMap(({ names, worktrees }) => [...names, ...worktrees]),
    }
    const home = yield* accounts.home(account)
    return { path, account, places, home, driver: drivers[account.provider] }
  })

  return {
    ListConversations: Effect.fn('ListConversations')(function* (of: {
      readonly projectId: ProjectId
      readonly accountId: AccountId
    }) {
      const { driver, home, places } = yield* find(of.projectId, of.accountId)
      const all = yield* Effect.mapError(driver.conversations(home), rejected)
      const known = yield* taken
      return all
        .filter(({ cwd, id }) => !known.has(id) && placeOf(cwd, places) !== null)
        .slice(0, MOST)
        .map((one) => ({ ...one, removed: !existsSync(one.cwd) }))
    }),

    BringIn: Effect.fn('BringIn')(
      function* (of: { readonly projectId: ProjectId; readonly accountId: AccountId; readonly id: ConversationId }) {
        const { account, driver, home, path, places } = yield* find(of.projectId, of.accountId)
        if ((yield* taken).has(of.id)) return yield* new Rejected({ message: 'This conversation is here already.' })
        const { cwd, items, providerThreadId, title } = yield* Effect.mapError(
          driver.adopt(of.id, places, home),
          rejected,
        )
        const base = defaultBranch(path).pipe(Effect.provideService(Exec, exec))
        const thread = yield* threads.adoptThread(of.projectId, account, {
          providerThreadId,
          title: title.length > LONGEST_TITLE ? titleFrom(title) : title,
          worktree: places.own.includes(cwd) ? null : { path: cwd, base: yield* base },
          items,
        })
        yield* sql`INSERT INTO brought_in ${sql.insert({ threadId: thread.id, conversation: of.id })}`.pipe(
          Effect.orDie,
        )
        return thread
      },
      bringing.withPermit,
      // Once there is a copy, there has to be a chat for it, also when the window goes.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    ),
  }
})
