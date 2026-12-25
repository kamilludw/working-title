import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { Exec } from '../src/backend/Exec.ts'
import { findWriters } from '../src/backend/git/writers.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Store } from '../src/backend/Store.ts'
import { type FileChange, ProjectId } from '../src/shared/domain.ts'
import { Commit } from '../src/shared/rpc/git.ts'

const SHOP = ProjectId.make('shop')
const NOW = Date.now()
const PRICE = ['export const toCents = (euros: number) => {', '  return Math.round(euros * 100)', '}']
const BASKET = ['export const total = (basket: Basket) =>', '  basket.lines.reduce(addLine, 0)']
const added = (lines: ReadonlyArray<string>) => ['@@ -1,0 +1,9 @@', ...lines.map((line) => `+${line}`)].join('\n')

const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'writers-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const root = join(dir, 'shop')
  mkdirSync(root)
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Ana')
  git('config', 'user.email', 'ana@example.com')
  const commit = (files: Readonly<Record<string, ReadonlyArray<string>>>) => {
    for (const [path, lines] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), `${lines.join('\n')}\n`)
    }
    git('add', '-A')
    git('commit', '-qm', 'Work')
    return Commit.make(git('rev-parse', 'HEAD'))
  }
  commit({ 'README.md': ['# Shop'] })
  const layer = Layer.mergeAll(
    Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env)))),
    Store.layer(join(dir, 'data.db')),
  )
  return { root, git, commit, layer }
})

/** Saves what a chat did to a file, by default in a worktree that is gone by now. */
const wrote = Effect.fnUntraced(function* (
  threadId: string,
  path: string,
  diff: string,
  {
    at = NOW - 60_000,
    id = `${threadId} ${path} ${diff.length}`,
    kind = 'update' as FileChange['kind'],
    projectId = 'shop',
  } = {},
) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`PRAGMA foreign_keys = OFF`
  yield* sql`INSERT INTO threads ${sql.insert({ id: threadId, projectId, title: threadId })} ON CONFLICT DO NOTHING`
  const content = { _tag: 'FileChange', changes: [{ path, kind, diff }] }
  yield* sql`INSERT INTO items ${sql.insert({ threadId, id, at, json: JSON.stringify({ id, status: 'completed', content }) })}`
})

const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | SqlClient.SqlClient>,
) => it.live(name, () => Effect.flatMap(setup, (repo) => Effect.provide(body(repo), repo.layer)))

describe('the chats that wrote a commit', () => {
  test('are those with its lines, squashed or formatted', ({ commit, root }) =>
    Effect.gen(function* () {
      yield* wrote('prices', '/gone/shop-prices/src/price.ts', `${PRICE.join('\n')}\n`, { kind: 'add', id: 'first' })
      yield* wrote('prices', '/gone/shop-prices/src/price.ts', added(['// Try something', '// else first']))
      yield* wrote('basket', 'src/basket.ts', added(BASKET), { at: NOW - 30_000, id: 'second' })
      // The same file, but something else in it.
      yield* wrote('other', '/x/src/price.ts', added([PRICE[2] ?? '', 'export const VAT = 0.19 // for books too']))
      yield* wrote('elsewhere', '/x/src/price.ts', added(PRICE), { projectId: 'notes' })
      yield* wrote('later', '/x/src/price.ts', added(PRICE), { at: NOW + 3_600_000 })
      const formatted = PRICE.map((line) => line.replace('  ', '\t') + (line.includes('return') ? ';' : ''))
      const both = commit({ 'src/price.ts': formatted, 'src/basket.ts': BASKET })
      assert.deepStrictEqual(yield* findWriters(SHOP, root, both), [
        { threadId: 'basket', itemId: 'second' },
        { threadId: 'prices', itemId: 'first' },
      ] as never)
    }))

  test('are found for one commit of many, and once when there is a fork', ({ commit, root }) =>
    Effect.gen(function* () {
      yield* wrote('prices', '/x/src/price.ts', added(PRICE), { id: 'one' })
      yield* wrote('prices', '/x/src/basket.ts', added([...BASKET, ...BASKET.map((line) => `// ${line}`)]), {
        id: 'two',
      })
      yield* wrote('fork', '/x/src/price.ts', added(PRICE), { id: 'one' })
      const one = commit({ 'src/price.ts': PRICE })
      assert.deepStrictEqual(yield* findWriters(SHOP, root, one), [{ threadId: 'prices', itemId: 'one' }] as never)
    }))

  test('are found for one line of many, whatever its folder is called', ({ commit, root }) =>
    Effect.gen(function* () {
      const path = 'packages/@acme/ui/src/price.ts'
      const [line = '', ...others] = [...BASKET, ...PRICE]
      yield* wrote('prices', `/x/${path}`, added([line, ...others]), { id: 'one' })
      commit({ [path]: ['// Prices'] })
      const one = commit({ [path]: ['// Prices', line] })
      assert.deepStrictEqual(yield* findWriters(SHOP, root, one), [{ threadId: 'prices', itemId: 'one' }] as never)
    }))

  test('are none when nothing fits', ({ commit, git, root }) =>
    Effect.gen(function* () {
      yield* wrote('prices', '/x/src/price.ts', added(PRICE))
      const price = commit({ 'src/price.ts': PRICE })
      assert.lengthOf(yield* findWriters(SHOP, root, price), 1)
      // Nobody wrote anything by indenting, moving or merging it.
      const indented = commit({ 'src/price.ts': PRICE.map((line) => `  ${line}`) })
      assert.deepStrictEqual(yield* findWriters(SHOP, root, indented), [])
      assert.deepStrictEqual(yield* findWriters(SHOP, root, commit({ 'src/a "b" ü.ts': PRICE })), [])
      git('checkout', '-qb', 'side', 'HEAD~1')
      commit({ 'side.txt': ['side'] })
      git('checkout', '-q', 'main')
      git('merge', '-q', '--no-ff', '-m', 'Merge', 'side')
      assert.deepStrictEqual(yield* findWriters(SHOP, root, Commit.make(git('rev-parse', 'HEAD'))), [])
    }))
})
