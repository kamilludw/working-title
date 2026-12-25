import { realpath } from 'node:fs/promises'
import { Effect, Fiber, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import type { AccountId, ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import { Accounts } from '../Accounts.ts'
import { Drivers, type ProviderError } from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { titleFrom } from '../title.ts'
import { defaultBranch, listWorktrees } from '../worktrees/repo.ts'

const rejected = ({ message }: ProviderError) => new Rejected({ message })
/** Longer ones are somebody's first message. */
const LONGEST_TITLE = 60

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
  const find = Effect.fnUntraced(function* (projectId: ProjectId, accountId: AccountId) {
    const { path } = yield* threads.findProject(projectId)
    const account = yield* accounts.find(accountId)
    // Agents name the folder without links.
    const own = [...new Set([path, yield* Effect.promise(() => realpath(path).catch(() => path))])]
    const worktrees = yield* listWorktrees(path, own).pipe(Effect.provideService(Exec, exec))
    const others = worktrees.flatMap((worktree) =>
      worktree.gone || own.includes(worktree.path) ? [] : [worktree.path],
    )
    const home = yield* accounts.home(account)
    return { path, account, own, folders: [...own, ...others], home, driver: drivers[account.provider] }
  })

  return {
    ListConversations: Effect.fn('ListConversations')(function* (of: {
      readonly projectId: ProjectId
      readonly accountId: AccountId
    }) {
      const { driver, folders, home } = yield* find(of.projectId, of.accountId)
      const all = yield* Effect.mapError(driver.conversations(folders, home), rejected)
      const known = yield* taken
      return all.filter(({ id }) => !known.has(id))
    }),

    BringIn: Effect.fn('BringIn')(
      function* (of: { readonly projectId: ProjectId; readonly accountId: AccountId; readonly id: ConversationId }) {
        const { account, driver, folders, home, own, path } = yield* find(of.projectId, of.accountId)
        if ((yield* taken).has(of.id)) return yield* new Rejected({ message: 'This conversation is here already.' })
        const { cwd, items, providerThreadId, title } = yield* Effect.mapError(
          driver.adopt(of.id, folders, home),
          rejected,
        )
        const base = defaultBranch(path).pipe(Effect.provideService(Exec, exec))
        const thread = yield* threads.adoptThread(of.projectId, account, {
          providerThreadId,
          title: title.length > LONGEST_TITLE ? titleFrom(title) : title,
          worktree: own.includes(cwd) ? null : { path: cwd, base: yield* base },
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
