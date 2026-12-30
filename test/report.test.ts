import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { reportHandlers } from '../src/backend/report.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import type { Workspace } from '../src/shared/domain.ts'
import { byTicket, lastWorkingDay, spanOf, toStandUp } from '../src/shared/report.ts'
import type { ProjectWork, WorkedOn } from '../src/shared/rpc/report.ts'
import { FakeGh } from './fakeGh.ts'

const DAY = new Date(2026, 11, 23)
const at = (hour: number, day = 23) => new Date(2026, 11, day, hour).getTime()

const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'report-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const shop = join(dir, 'shop')
  mkdirSync(shop)
  mkdirSync(join(dir, 'notes'))
  const gitHub = new FakeGh(join(dir, 'bin'))
  const env = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), PATH: gitHub.path } as Env
  writeFileSync(
    join(dir, 'gitconfig'),
    '[user]\n  name = Ana\n  email = ana@example.com\n[log]\n  showSignature = true\n',
  )
  const gitIn = (cwd: string, args: ReadonlyArray<string>, more: Env = {}) =>
    execFileSync('git', args, { cwd, env: { ...env, ...more }, encoding: 'utf8', stdio: 'pipe' }).trim()
  const git = (...args: ReadonlyArray<string>) => gitIn(shop, args)
  /** Commits something of its own, written then and committed at `committed`. */
  const commit = (
    subject: string,
    written: number,
    { committed = written, email = 'ana@example.com', cwd = shop } = {},
  ) => {
    writeFileSync(join(cwd, `${subject.replace(/\W/g, '')}.txt`), `${written}`)
    gitIn(cwd, ['add', '.'])
    gitIn(cwd, ['commit', '-qm', subject], {
      GIT_AUTHOR_EMAIL: email,
      GIT_AUTHOR_DATE: `@${written / 1000} +0000`,
      GIT_COMMITTER_DATE: `@${committed / 1000} +0000`,
    })
  }
  git('init', '-qb', 'main')
  git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  commit('First', at(12, 1))

  const thread = (id: string, projectId: string, title: string, worktree: string | null = null, kept?: string) => ({
    ...{ id, projectId, title },
    worktree: worktree === null ? null : { path: worktree, base: 'main', ...(kept !== undefined && { branch: kept }) },
  })
  const threads = [
    // Its worktree is there again, with another branch.
    thread('a', 'shop', 'Prices', join(dir, 'shop-it7'), 'IT-6-old'),
    thread('b', 'shop', 'Ask about ADPLAT-3'),
    thread('c', 'notes', 'Shopping list'),
    thread('d', 'shop', 'Long ago'),
    // Their worktrees were removed.
    thread('e', 'shop', 'Tills', join(dir, 'shop-it8'), 'IT-8-tills'),
    thread('f', 'shop', 'By hand', join(dir, 'shop-it9')),
  ]
  const workspace = {
    projects: [
      { id: 'shop', name: 'shop', path: shop, allowed: [] },
      { id: 'notes', name: 'notes', path: join(dir, 'notes'), allowed: [] },
      // The same repo once more.
      { id: 'twin', name: 'twin', path: join(dir, 'shop-it7'), allowed: [] },
    ],
    threads,
  } as unknown as Workspace
  const layer = Layer.mergeAll(
    Layer.mock(Threads, {
      workspace: Stream.make(workspace),
      isLookedAt: () => false,
      seesQuestions: () => false,
      isSetUnread: () => false,
      cutOff: [],
      unfinished: [],
    }),
    Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(env)))),
    Store.layer(join(dir, 'data.db')),
  )
  return { dir, shop, git, gitIn, commit, gitHub, layer }
})

describe('what was done on a day', () => {
  it.live('has the commits of the user on every branch, each of them once', () =>
    Effect.gen(function* () {
      const { commit, dir, git, gitIn, layer } = yield* setup
      const it7 = join(dir, 'shop-it7')
      git('worktree', 'add', '-qb', 'IT-7-prices', it7)
      commit('Too early', at(0) - 1000, { cwd: it7 })
      commit('Round prices', at(9), { cwd: it7 })
      commit('Theirs', at(10), { cwd: it7, email: 'ben@example.com' })
      commit('Not mine', at(10), { cwd: it7, email: 'joana@example.com' })
      commit('Too late', at(0, 24), { cwd: it7 })
      // Rebased the day after, which leaves the old one on a branch.
      git('checkout', '-qb', 'old')
      commit('ADPLAT-1: Add a basket', at(11))
      git('checkout', '-qb', 'new', 'main')
      commit('Between', at(12, 20))
      gitIn(join(dir, 'shop'), ['cherry-pick', 'old'], { GIT_COMMITTER_DATE: `@${at(9, 24) / 1000} +0000` })
      commit('ADPLAT-1: Add a basket (#4)', at(16))
      commit('fixup! ADPLAT-1: Add a basket', at(17))
      git('merge', '-q', '--no-ff', '-m', 'Merge it', 'IT-7-prices')
      // Only a detached worktree has this one.
      const loose = join(dir, 'loose')
      git('worktree', 'add', '-q', '--detach', loose, 'main')
      commit('Try something', at(18), { cwd: loose })
      writeFileSync(join(dir, 'shop', 'First.txt'), 'changed')
      git('stash')

      yield* Effect.gen(function* () {
        const api = yield* reportHandlers
        const { problems, projects } = yield* api.ReadWork(spanOf(DAY))
        assert.deepStrictEqual(problems, [])
        assert.deepStrictEqual(
          projects.map(({ commits, projectId }) => [
            projectId,
            commits.map(({ subject, ticket }) => [subject, ticket]),
          ]),
          [
            [
              'shop',
              [
                ['Round prices', 'IT-7'],
                ['ADPLAT-1: Add a basket', 'ADPLAT-1'],
                ['Try something', null],
              ],
            ],
          ] as unknown as never,
        )
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live('takes no ticket from a branch that only began after a commit', () =>
    Effect.gen(function* () {
      const { commit, dir, git, gitIn, layer } = yield* setup
      commit('Tidy up', at(9))
      const it7 = join(dir, 'shop-it7')
      git('worktree', 'add', '-qb', 'IT-7-prices', it7)
      commit('Tidy up more', at(10))
      commit('Round prices', at(11), { cwd: it7 })
      // In the same second, as agents do.
      commit('And again', at(11), { cwd: it7 })
      yield* Effect.gen(function* () {
        const api = yield* reportHandlers
        const tickets = Effect.map(api.ReadWork(spanOf(DAY)), ({ projects }) =>
          projects[0]?.commits.map(({ subject, ticket }) => [subject, ticket]),
        )
        const expected = [
          ['Tidy up', null],
          ['Tidy up more', null],
          ['Round prices', 'IT-7'],
          ['And again', 'IT-7'],
        ] as unknown as never
        assert.deepStrictEqual(yield* tickets, expected)
        gitIn(join(dir, 'shop'), ['merge', '-q', '--no-ff', '-m', 'Merge it', 'IT-7-prices'])
        assert.deepStrictEqual(yield* tickets, expected)
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live('shows a subject once for each ticket', () =>
    Effect.gen(function* () {
      const { commit, dir, git, gitIn, layer } = yield* setup
      const [it7, it8] = [join(dir, 'shop-it7'), join(dir, 'shop-it8')]
      git('worktree', 'add', '-qb', 'IT-7-prices', it7)
      git('worktree', 'add', '-qb', 'IT-8-tills', it8)
      commit('Fix tests', at(9), { cwd: it7 })
      commit('Fix tests', at(10), { cwd: it8 })
      commit('Fix tests', at(11), { cwd: it8 })
      // The same one again, and what came of it all.
      gitIn(join(dir, 'shop'), ['cherry-pick', 'IT-8-tills~1'])
      commit('fixup! Fix tests', at(12))
      commit('Fix tests (#4)', at(13))
      yield* Effect.gen(function* () {
        const { projects } = yield* (yield* reportHandlers).ReadWork(spanOf(DAY))
        assert.deepStrictEqual(
          projects[0]?.commits.map(({ subject, ticket }) => [subject, ticket]),
          [
            ['Fix tests', 'IT-7'],
            ['Fix tests', 'IT-8'],
          ] as unknown as never,
        )
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live('has chats and tokens, and says nothing of what isn’t a repo', () =>
    Effect.gen(function* () {
      const { dir, git, layer } = yield* setup
      git('worktree', 'add', '-qb', 'IT-7-prices', join(dir, 'shop-it7'))
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`PRAGMA foreign_keys = OFF`
        const said = [
          ['b', at(8)],
          ['a', at(9)],
          ['a', at(10)],
          ['c', at(11)],
          ['e', at(12)],
          ['f', at(13)],
          ['d', at(9, 22)],
        ] as const
        for (const [index, [threadId, when]] of said.entries())
          yield* sql`INSERT INTO items ${sql.insert({ threadId, id: `${index}`, json: '{}', at: when })}`
        const use = { account: 'claude', provider: 'claude', projectId: 'shop', cached: 5, output: 2, cost: 0.5 }
        for (const [turn, when] of [at(8), at(9), at(9, 22)].entries())
          yield* sql`INSERT INTO token_usage ${sql.insert({ ...use, threadId: 'a', turn: `${turn}`, at: when, input: 10 })}`
        const api = yield* reportHandlers
        const { problems, projects } = yield* api.ReadWork(spanOf(DAY))
        assert.deepStrictEqual(problems, [])
        assert.deepStrictEqual(projects as unknown, [
          {
            projectId: 'shop',
            commits: [],
            chats: [
              { projectId: 'shop', threadId: 'b', title: 'Ask about ADPLAT-3', ticket: 'ADPLAT-3' },
              { projectId: 'shop', threadId: 'a', title: 'Prices', ticket: 'IT-7' },
              { projectId: 'shop', threadId: 'e', title: 'Tills', ticket: 'IT-8' },
              { projectId: 'shop', threadId: 'f', title: 'By hand', ticket: null },
            ],
            tokens: { input: 20, cached: 10, output: 4, cost: 1 },
          },
          {
            projectId: 'notes',
            commits: [],
            chats: [{ projectId: 'notes', threadId: 'c', title: 'Shopping list', ticket: null }],
            tokens: null,
          },
        ])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live('has a copy of a chat only on days when something was said in it', () =>
    Effect.gen(function* () {
      const { layer } = yield* setup
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO projects ${sql.insert({ id: 'shop', name: 'shop', path: '/shop' })}`
        const say = (threadId: string, id: string, when: number) =>
          sql`INSERT INTO items ${sql.insert({ threadId, id, json: '{}', at: when })}`
        // The names say nothing of which came first.
        for (const id of ['d', 'b', 'a'])
          yield* sql`INSERT INTO threads ${sql.insert({ id, projectId: 'shop', title: id })}`
        for (const id of ['d', 'b', 'a']) yield* say(id, 'first', at(9, 22))
        // The last is a copy of the copy.
        for (const id of ['b', 'a']) yield* say(id, 'second', at(8))
        const api = yield* reportHandlers
        const chats = (day: Date) =>
          Effect.map(api.ReadWork(spanOf(day)), ({ projects }) =>
            projects.flatMap(({ chats }) => chats.map(({ threadId }) => `${threadId}`)),
          )
        const before = new Date(2026, 11, 22)
        assert.deepStrictEqual(yield* chats(before), ['d'])
        assert.deepStrictEqual(yield* chats(DAY), ['b'])
        yield* say('a', 'third', at(10))
        assert.deepStrictEqual(yield* chats(DAY), ['b', 'a'])
        // Merged into the first, it still was said here.
        yield* say('d', 'a/third', at(10))
        assert.deepStrictEqual(yield* chats(DAY), ['b', 'a'])
        // Without the first, its copy is all there is of that day.
        yield* sql`DELETE FROM items WHERE threadId = 'd'`
        yield* sql`DELETE FROM threads WHERE id = 'd'`
        assert.deepStrictEqual(yield* chats(before), ['b'])
      }).pipe(Effect.provide(layer))
    }),
  )

  it.live('has the pull requests, from questions that change nothing', () =>
    Effect.gen(function* () {
      const { gitHub, layer } = yield* setup
      const one = (number: number, title: string, headRefName = 'x') => ({
        ...{ number, title, headRefName, url: `https://github.com/acme/shop/pull/${number}` },
      })
      const review = (login: string, when: number) => ({
        author: { login },
        submittedAt: new Date(when).toISOString(),
      })
      gitHub.set({
        workedOn: {
          opened: [one(1, 'Add a basket', 'IT-7-basket')],
          merged: [one(1, 'Add a basket', 'IT-7-basket')],
          reviewed: [
            { ...one(2, 'ADPLAT-2 Tills'), reviews: { nodes: [review('ana', at(9)), review('ana', at(9, 24))] } },
            { ...one(3, 'Other'), reviews: { nodes: [review('ben', at(9)), review('ana', at(9, 22))] } },
          ],
        },
      })
      yield* Effect.gen(function* () {
        const api = yield* reportHandlers
        const { cut, found, problems } = yield* api.ReadWorkedOn(spanOf(DAY))
        assert.deepStrictEqual([cut, problems], [[], []])
        assert.deepStrictEqual(
          found.map(({ number, ticket, what }) => [number, ticket, ...what]),
          [
            [1, 'IT-7', 'opened', 'merged'],
            [2, 'ADPLAT-2', 'reviewed'],
          ],
        )
        assert.deepStrictEqual(gitHub.changes(), [])
        const asked = JSON.parse(gitHub.calls().find(({ input }) => input !== '')?.input ?? '{}').variables
        const [from, to] = [new Date(at(0)).toISOString(), new Date(at(0, 24) - 1).toISOString()]
        assert.strictEqual(asked.merged, `repo:acme/shop is:pr author:@me merged:${from}..${to}`)

        // GitHub gives so many at once, of all that changed since that day.
        gitHub.set({ moreWorkedOn: { reviewed: 1 } })
        const some = yield* api.ReadWorkedOn(spanOf(DAY))
        assert.deepStrictEqual([some.cut as ReadonlyArray<string>, some.found], [['shop'], found])

        gitHub.set({ fail: { code: 4, stderr: 'gh auth login' } })
        const failed = yield* api.ReadWorkedOn(spanOf(DAY))
        assert.deepStrictEqual(failed.found, [])
        assert.lengthOf(failed.problems, 1)
      }).pipe(Effect.provide(layer))
    }),
  )
})

describe('days', () => {
  it('go back over a weekend', () => {
    const before = (day: number) => lastWorkingDay(new Date(2026, 11, day)).getDate()
    // The 21st is a Monday.
    assert.deepStrictEqual([18, 19, 20, 21, 22].map(before), [17, 18, 18, 18, 21])
  })
  it('are those of the calendar, also when the clocks change', () => {
    const { from, to } = spanOf(new Date(2026, 9, 25))
    assert.strictEqual(new Date(from).getDate(), 25)
    assert.deepStrictEqual([new Date(to).getDate(), new Date(to).getHours()], [26, 0])
    assert.strictEqual(spanOf(DAY, new Date(2026, 11, 21)).from, at(0, 21))
  })
})

describe('the text for a stand-up', () => {
  it('has a line for each ticket, and says nothing twice', () => {
    const work = {
      commits: [
        { commit: '1', subject: 'IT-7: Round prices', ticket: 'IT-7' },
        { commit: '2', subject: 'Tidy up', ticket: null },
        { commit: '3', subject: 'IT-7 Add a till (#4)', ticket: 'IT-7' },
      ],
      chats: [
        { threadId: 'a', title: 'Prices', ticket: 'IT-7' },
        { threadId: 'b', title: 'Ask about tills', ticket: 'IT-8' },
        { threadId: 'c', title: 'Look around', ticket: null },
      ],
    } as unknown as ProjectWork
    const pullRequest = {
      ...{ projectId: 'shop', number: 4, title: 'IT-7 Add a till', url: 'https://a.example/4', ticket: 'IT-7' },
      what: ['opened', 'merged'],
    } as unknown as WorkedOn
    const tickets = byTicket(work, [pullRequest])
    const urlOf = (ticket: string) => (ticket === 'IT-7' ? 'https://t.example/IT-7' : null)
    assert.strictEqual(
      toStandUp('Wed 23 December', [{ name: 'shop', tickets, urlOf }]),
      `Wed 23 December

**shop**
- [IT-7](https://t.example/IT-7): Round prices; Add a till ([#4](https://a.example/4) opened, merged)
- IT-8: Ask about tills
- Tidy up
- Look around
`,
    )
    assert.strictEqual(
      toStandUp('Wed 23 December', [], 'Some may be missing.'),
      'Wed 23 December\n\nSome may be missing.\n',
    )
  })
})
