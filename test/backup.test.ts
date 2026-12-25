import { mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer, type Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { backUpDaily } from '../src/backend/backup.ts'
import { DailyBackup } from '../src/backend/DailyBackup.ts'
import { Threads } from '../src/backend/Threads.ts'
import type { ThreadState, Workspace } from '../src/shared/domain.ts'

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'backup-'))
  file = join(dir, 'data.db')
  const db = new DatabaseSync(file)
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('kept')")
  for (let i = 0; i < 500; i++) db.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(500))
  db.close()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const copies = () =>
  readdirSync(dir)
    .filter((name) => /^data\.db\.(?!.*-(wal|shm)$)/.test(name))
    .sort()
const sql = () => SqliteClient.layer({ filename: file })

describe('a copy of the database a day', () => {
  it.effect('is whole and private, and leaves three, and those from before an upgrade alone', () =>
    Effect.gen(function* () {
      for (const last of ['7', '30']) writeFileSync(`${file}.${last}`, '')
      // The Mac lost power in the middle of it.
      writeFileSync(`${file}.day-2026-11-30.part`, '')
      yield* backUpDaily(file, '2026-12-01')
      const { size } = statSync(`${file}.day-2026-12-01`)
      const db = new DatabaseSync(`${file}.day-2026-12-01`, { readOnly: true })
      assert.strictEqual(db.prepare('SELECT x FROM t').get()?.x, 'kept')
      db.close()
      assert.strictEqual(statSync(`${file}.day-2026-12-01`).mode & 0o777, 0o600)
      yield* backUpDaily(file, '2026-12-01')
      assert.strictEqual(statSync(`${file}.day-2026-12-01`).size, size)
      for (const day of ['2026-12-02', '2026-12-31', '2027-01-01']) yield* backUpDaily(file, day)
      assert.deepStrictEqual(copies(), [
        'data.db.30',
        'data.db.7',
        'data.db.day-2026-12-02',
        'data.db.day-2026-12-31',
        'data.db.day-2027-01-01',
      ])
    }).pipe(Effect.provide(sql())),
  )

  it.effect('never replaces a good one when the database is damaged', () =>
    Effect.gen(function* () {
      yield* Effect.provide(backUpDaily(file, '2026-12-01'), sql())
      truncateSync(file, statSync(file).size / 2)
      yield* Effect.exit(Effect.provide(backUpDaily(file, '2026-12-02'), sql()))
      assert.deepStrictEqual(copies(), ['data.db.day-2026-12-01'])
    }),
  )

  it.effect('waits while an agent works, unless there is none of yesterday', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(new Date('2026-12-24T08:00').getTime())
      writeFileSync(`${file}.day-2026-12-23`, '')
      const chats = (tag: ThreadState['_tag']) => ({ threads: [{ state: { _tag: tag } }] }) as unknown as Workspace
      const workspace = yield* SubscriptionRef.make(chats('Running'))
      const threads = Layer.succeed(Threads, {
        workspace: SubscriptionRef.changes(workspace) as Stream.Stream<Workspace>,
      } as Threads['Service'])
      yield* Layer.build(DailyBackup(file).pipe(Layer.provide(threads), Layer.provide(sql())))
      const days = () => copies().map((name) => name.slice('data.db.day-2026-12-'.length))
      // Copying takes real time, which the clock of the test knows nothing of.
      const pass = (time: '1 minute' | '1 hour' | '1 day') =>
        Effect.andThen(
          TestClock.adjust(time),
          Effect.promise(() => new Promise((done) => setTimeout(done, 300))),
        )
      // The clock goes on, as the look before may have ended too late for the last hour.
      const passUntil = (...wanted: ReadonlyArray<string>) =>
        Effect.repeat(pass('1 minute'), { until: () => days().join() === wanted.join(), times: 200 }).pipe(
          Effect.andThen(Effect.sync(() => assert.deepStrictEqual(days(), wanted))),
        )
      yield* pass('1 hour')
      assert.deepStrictEqual(days(), ['23'])
      // A question can wait for days, and loses nothing by it.
      yield* SubscriptionRef.set(workspace, chats('AwaitingApproval'))
      yield* pass('1 hour')
      yield* passUntil('23', '24')
      yield* SubscriptionRef.set(workspace, chats('Running'))
      yield* pass('1 day')
      yield* pass('1 hour')
      assert.deepStrictEqual(days(), ['23', '24'])
      yield* pass('1 day')
      yield* pass('1 hour')
      yield* passUntil('23', '24', '26')
    }),
  )
})
