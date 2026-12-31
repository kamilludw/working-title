import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { listUnopened } from '../src/backend/context/unopened.ts'
import { Store } from '../src/backend/Store.ts'
import { withStep } from '../src/backend/subagents.ts'
import { type ItemContent, ItemId, ProjectId, ThreadId } from '../src/shared/domain.ts'

const DAY = 24 * 60 * 60_000
const NOW = new Date(2026, 11, 31, 12).getTime()
const projectId = ProjectId.make('p')

/** A project with a chat from 40 days ago, and notes as old as that. */
const setUp = Effect.gen(function* () {
  const root = mkdtempSync(join(tmpdir(), 'hearthside-unopened-'))
  yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(root, { recursive: true, force: true })))
  const dir = join(root, '.agents/memory/shop-12ab34cd')
  mkdirSync(dir, { recursive: true })
  const note = (file: string, days = 40) => {
    writeFileSync(join(dir, file), file)
    utimesSync(join(dir, file), new Date(NOW - days * DAY), new Date(NOW - days * DAY))
  }
  const store = yield* Store
  const sql = yield* SqlClient.SqlClient
  yield* store.addProject({ id: projectId, name: 'shop', path: '/shop', allowed: [], reviewers: [] })
  let count = 0
  const chat = Effect.fnUntraced(function* (days: number, ...did: ReadonlyArray<ItemContent>) {
    const id = ThreadId.make(`t${count++}`)
    yield* sql`INSERT INTO threads ${sql.insert({ id, projectId, title: 'Chat' })}`
    yield* store.saveItems(
      id,
      did.map((content, at) => ({
        ...{ id: ItemId.make(`${at}`), status: 'completed' as const, at: NOW - days * DAY, content },
      })),
    )
    return id
  })
  const unopened = (dirs: Parameters<typeof listUnopened>[1] = [dir]) => listUnopened(projectId, dirs, NOW)
  return { chat, dir, note, sql, unopened }
})
const said: ItemContent = { _tag: 'UserMessage', text: 'hi' }
const command = (command: string, output = ''): ItemContent => ({ _tag: 'Command', command, output })
const tool = (name: string): ItemContent => ({ _tag: 'Tool', name, input: '', output: '' })
const using = <A, E>(run: Effect.Effect<A, E, Store | SqlClient.SqlClient | import('effect').Scope.Scope>) =>
  run.pipe(Effect.provide(Store.layer(':memory:')), Effect.scoped)

describe('the notes that no chat has opened in a month', () => {
  it.effect('are those that no agent read, changed or named in a command', () =>
    using(
      Effect.gen(function* () {
        const { chat, dir, note, unopened } = yield* setUp
        for (const name of ['read', 'run', 'helped', 'written', 'printed', 'old-read', 'told', 'past'])
          note(`${name}.md`)
        const helper = withStep(
          { _tag: 'Subagent', name: 'Look', prompt: `See ${dir}/told.md`, steps: [], result: '' },
          tool(`Read ${dir}/helped.md`),
        )
        yield* chat(40, said, tool(`Read ${dir}/past.md`))
        yield* chat(
          3,
          tool(`Read ${dir}/read.md`),
          command(`sed -n 1,80p '${dir}/run.md'`),
          ...(helper ? [helper] : []),
          { _tag: 'FileChange', changes: [{ path: join(dir, 'written.md'), kind: 'update', diff: '' }] },
          command('rg port ~/.agents', `${dir}/printed.md: 4711`),
          // The same name elsewhere.
          tool('Read /shop/docs/printed.md'),
        )
        assert.deepStrictEqual([...(yield* unopened())].sort(), ['old-read.md', 'past.md', 'printed.md', 'told.md'])
      }),
    ),
  )

  it.effect('are none after a command that opened all, and those opened under the folder’s earlier name count', () =>
    using(
      Effect.gen(function* () {
        const { chat, dir, note, unopened } = yield* setUp
        note('a.md')
        note('b.md')
        yield* chat(40, said)
        yield* chat(3, command('cd ~/.claude/projects/-shop/memory && cat a.md'))
        assert.deepStrictEqual(yield* unopened(), ['a.md', 'b.md'])
        assert.deepStrictEqual(yield* unopened([dir, '/Users/me/.claude/projects/-shop/memory']), ['b.md'])
        yield* chat(2, command(`head -20 ${dir}/*.md`))
        assert.deepStrictEqual(yield* unopened(), [])
      }),
    ),
  )

  it.effect('are none of the last 30 days, and none while the project is newer than that here', () =>
    using(
      Effect.gen(function* () {
        const { chat, note, sql, unopened } = yield* setUp
        note('old.md')
        note('young.md', 29)
        yield* chat(29, said)
        assert.deepStrictEqual(yield* unopened(), [])
        // It was said elsewhere, before the app was used.
        const threadId = yield* chat(50, said)
        yield* sql`INSERT INTO brought_in ${sql.insert({ threadId, conversation: 'c' })}`
        assert.deepStrictEqual(yield* unopened(), [])
        // A new chat made from that one has a copy of it.
        yield* chat(50, said)
        assert.deepStrictEqual(yield* unopened(), [])
      }),
    ),
  )

  it.effect('are there from the 31st day on', () =>
    using(
      Effect.gen(function* () {
        const { chat, note, unopened } = yield* setUp
        note('old.md')
        yield* chat(31, said)
        assert.deepStrictEqual(yield* unopened(), ['old.md'])
        yield* chat(3, said)
        assert.deepStrictEqual(yield* unopened(), ['old.md'])
      }),
    ),
  )
})
