import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { Cache, Effect, Fiber, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import type { Account, AccountId, Project, ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { Conversation, ConversationId, Distant, Distants } from '../../shared/rpc/bringIn.ts'
import { snippetOf, wordsIn } from '../../shared/search.ts'
import { Accounts } from '../Accounts.ts'
import { Drivers, type Kept, type ProviderError } from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { isInside } from '../files/paths.ts'
import { Threads } from '../Threads.ts'
import { titleFrom } from '../title.ts'
import { defaultBranch, listWorktrees } from '../worktrees/repo.ts'
import { type Places, placeOf } from './places.ts'
import { MOST_FOUND, placeOfWords } from './said.ts'

const rejected = ({ message }: ProviderError) => new Rejected({ message })
/** Longer ones are somebody's first message. */
const LONGEST_TITLE = 60
const MOST = 500
const LISTS_LAST = '10 seconds'

/** What an account told of a search so far. */
interface Answer extends Pick<Distants, 'cut' | 'reading'> {
  readonly hits: ReadonlyArray<Omit<Distant, 'projectId'> & { readonly project: Pick<Project, 'id'> }>
  readonly failed: boolean
}

/** Until when each conversation that is here is known. */
type Known = ReadonlyMap<string, number>
const isOffered = ({ at, id }: Pick<Kept, 'at' | 'id'>, known: Known) =>
  at > (known.get(id) ?? Number.NEGATIVE_INFINITY)
const told = ({ at, cwd, id, title }: Kept, known: Known): Conversation => ({
  ...{ id, title, cwd, at },
  removed: !existsSync(cwd),
  wentOn: known.has(id),
})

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

  // The app's own go on nowhere else.
  const taken = sql<{ id: string; at: number | null }>`SELECT providerThreadId AS id, NULL AS at FROM threads
      WHERE providerThreadId IS NOT NULL
    UNION SELECT value ->> '$.providerThreadId', NULL FROM threads, json_each(away)
    UNION SELECT conversation, at FROM brought_in`.pipe(
    Effect.map((rows): Known => {
      const known = new Map<string, number>()
      for (const { at, id } of rows)
        known.set(id, Math.max(at ?? Number.POSITIVE_INFINITY, known.get(id) ?? Number.NEGATIVE_INFINITY))
      return known
    }),
    Effect.orDie,
  )
  const worktreesOf = (path: string) =>
    listWorktrees(path, []).pipe(
      Effect.provideService(Exec, exec),
      Effect.map((all) => all.flatMap((worktree) => (worktree.gone ? [] : [worktree.path]))),
    )
  const placesOf = Effect.fnUntraced(function* (projectId: ProjectId) {
    const { path } = yield* threads.findProject(projectId)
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
    return {
      own,
      worktrees,
      others: others.flatMap(({ names, worktrees }) => [...names, ...worktrees]),
    } satisfies Places
  })
  const find = Effect.fnUntraced(function* (projectId: ProjectId, accountId: AccountId) {
    const { path } = yield* threads.findProject(projectId)
    const account = yield* accounts.find(accountId)
    const places = yield* placesOf(projectId)
    const home = yield* accounts.home(account)
    return { path, account, places, home, driver: drivers[account.provider] }
  })

  /** Kept while the user types, as it takes a process for each project and account. */
  const allPlaces = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
      const all = yield* Effect.forEach(
        workspace?.projects ?? [],
        ({ id, name }) =>
          Effect.map(placesOf(id), (places) => [{ id, name, places }]).pipe(
            // One whose folder is gone has nothing to go on with.
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 4 },
      )
      return all.flat()
    }),
    LISTS_LAST,
  )
  const lists = yield* Cache.make({
    capacity: 50,
    timeToLive: LISTS_LAST,
    lookup: Effect.fnUntraced(function* (accountId: AccountId) {
      const account = yield* accounts.find(accountId)
      const home = yield* accounts.home(account)
      const [projects, kept] = yield* Effect.all([allPlaces, drivers[account.provider].conversations(home)], {
        concurrency: 2,
      })
      const all = kept.flatMap((one) => {
        const project = projects.find(({ places }) => placeOf(one.cwd, places) !== null)
        return project ? [{ ...one, project }] : []
      })
      return { home, all }
    }),
  })
  /** What one account has of the words. */
  const searchIn = ({ id: accountId, provider }: Account, words: ReadonlyArray<string>): Stream.Stream<Answer> =>
    Effect.gen(function* () {
      const { all, home } = yield* Cache.get(lists, accountId)
      const known = yield* taken
      const free = new Map(all.flatMap((one) => (isOffered(one, known) ? [[one.id, one]] : [])))
      const among = [...free.values()].map(({ at, id, project, title }) => ({
        id,
        at,
        names: `${title}\n${project.name}`,
      }))
      return drivers[provider].search(words, among, home).pipe(
        Stream.map(({ found, ...rest }) => ({
          ...rest,
          hits: found.flatMap(({ id, text, words: there }) => {
            const one = free.get(id)
            return one
              ? [
                  {
                    project: one.project,
                    conversation: told(one, known),
                    accountId,
                    snippet: snippetOf(text, words),
                    words: there,
                  },
                ]
              : []
          }),
          failed: false,
        })),
      )
    }).pipe(
      Stream.unwrap,
      Stream.catch(({ message }) =>
        Stream.fromEffect(
          Effect.as(Effect.logWarning(`no search in other conversations: ${message}`), {
            hits: [],
            cut: false,
            reading: false,
            failed: true,
          }),
        ),
      ),
    )

  return {
    ListConversations: Effect.fn('ListConversations')(function* (of: {
      readonly projectId: ProjectId
      readonly accountId: AccountId
    }) {
      const { driver, home, places } = yield* find(of.projectId, of.accountId)
      const all = yield* Effect.mapError(driver.conversations(home), rejected)
      const known = yield* taken
      return all
        .filter((one) => isOffered(one, known) && placeOf(one.cwd, places) !== null)
        .slice(0, MOST)
        .map((one) => told(one, known))
    }),

    SearchElsewhere: ({ query }: { readonly query: string }) =>
      Effect.gen(function* () {
        const words = wordsIn(query)
        const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
        const asked = (workspace?.accounts ?? []).filter(({ provider }) => provider !== 'local')
        const answers = Stream.mergeAll(
          asked.map((account) => Stream.map(searchIn(account, words), (answer) => [account.id, answer] as const)),
          { concurrency: 'unbounded' },
        )
        return answers.pipe(
          Stream.scan(
            () => new Map<AccountId, Answer>(),
            (all, [id, answer]) => new Map(all).set(id, answer),
          ),
          Stream.map((all): Distants => {
            const told = [...all]
            const hits = told.flatMap(([, { hits }]) => hits).toSorted((a, b) => b.conversation.at - a.conversation.at)
            return {
              hits: hits.slice(0, MOST_FOUND).map(({ project, ...hit }) => ({ ...hit, projectId: project.id })),
              cut: hits.length > MOST_FOUND || told.some(([, { cut }]) => cut),
              reading: all.size < asked.length || told.some(([, { reading }]) => reading),
              failed: told.flatMap(([id, { failed }]) => (failed ? [id] : [])),
            }
          }),
        )
      }).pipe(Stream.unwrap),

    BringIn: Effect.fn('BringIn')(
      function* (of: {
        readonly projectId: ProjectId
        readonly accountId: AccountId
        readonly id: ConversationId
        readonly at: number
        readonly words: ReadonlyArray<string>
      }) {
        const { account, driver, home, path, places } = yield* find(of.projectId, of.accountId)
        if (!isOffered(of, yield* taken)) return yield* new Rejected({ message: 'This conversation is here already.' })
        // From before the copy: what is said there meanwhile may not be in it.
        const at = Date.now()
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
        yield* sql`INSERT INTO brought_in ${sql.insert({ threadId: thread.id, conversation: of.id, at })}`.pipe(
          Effect.orDie,
        )
        return { thread, itemId: placeOfWords(items, of.words) }
      },
      bringing.withPermit,
      // Once there is a copy, there has to be a chat for it, also when the window goes.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    ),
  }
})
