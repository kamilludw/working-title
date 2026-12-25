import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { backUpDaily } from '../src/backend/backup.ts'
import { DailyBackup } from '../src/backend/DailyBackup.ts'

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

describe('a copy of the database a day', () => {
  it.effect('is whole and private, and leaves three, and those from before an upgrade alone', () =>
    Effect.gen(function* () {
      for (const last of ['7', '30']) writeFileSync(`${file}.${last}`, '')
      // The Mac lost power in the middle of it.
      for (const left of ['part', 'part-journal']) writeFileSync(`${file}.day-2026-11-30.${left}`, '')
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
    }),
  )

  it.effect('never replaces a good one when the database is damaged', () =>
    Effect.gen(function* () {
      yield* backUpDaily(file, '2026-12-01')
      truncateSync(file, statSync(file).size / 2)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(backUpDaily(file, '2026-12-02'))))
      assert.deepStrictEqual(copies(), ['data.db.day-2026-12-01'])
    }),
  )

  it.live('is of one moment, whatever is written meanwhile', () =>
    Effect.gen(function* () {
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE pairs (one INTEGER, other INTEGER)')
      const add = db.prepare('INSERT INTO pairs VALUES (?, ?)')
      const write = (n: number) => {
        db.exec('BEGIN')
        add.run(n, 0)
        db.exec(`UPDATE pairs SET other = one; COMMIT`)
      }
      write(0)
      const copying = yield* Effect.forkChild(backUpDaily(file, '2026-12-01'), { startImmediately: true })
      let written = 0
      while (!existsSync(`${file}.day-2026-12-01`)) {
        write(++written)
        yield* Effect.sleep('1 millis')
      }
      yield* Fiber.join(copying)
      db.close()
      const copy = new DatabaseSync(`${file}.day-2026-12-01`, { readOnly: true })
      assert.strictEqual(copy.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
      const { half, last, rows } = copy
        .prepare('SELECT count(*) AS rows, max(one) AS last, sum(one <> other) AS half FROM pairs')
        .get() as Record<string, number>
      copy.close()
      assert.deepStrictEqual([half, rows], [0, (last ?? 0) + 1])
    }),
  )

  it.live('leaves the old ones alone when the app quits in the middle', () =>
    Effect.gen(function* () {
      yield* backUpDaily(file, '2026-12-01')
      const copying = yield* Effect.forkChild(backUpDaily(file, '2026-12-02'), { startImmediately: true })
      yield* Effect.sleep('1 millis')
      yield* Fiber.interrupt(copying)
      assert.deepStrictEqual(
        copies().filter((name) => !name.endsWith('.part')),
        ['data.db.day-2026-12-01'],
      )
      yield* backUpDaily(file, '2026-12-03')
      assert.deepStrictEqual(copies(), ['data.db.day-2026-12-01', 'data.db.day-2026-12-03'])
    }),
  )

  it.effect('is made every day the app is open', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(new Date('2026-12-24T08:00').getTime())
      yield* Layer.build(DailyBackup(file))
      const days = () => copies().map((name) => name.slice('data.db.day-2026-12-'.length))
      // Copying takes real time, which the clock of the test knows nothing of.
      const passUntil = (...wanted: ReadonlyArray<string>) =>
        Effect.andThen(
          TestClock.adjust('10 seconds'),
          Effect.promise(() => new Promise((done) => setTimeout(done, 50))),
        ).pipe(
          Effect.repeat({ until: () => days().join() === wanted.join(), times: 1_200 }),
          Effect.andThen(Effect.sync(() => assert.deepStrictEqual(days(), wanted))),
        )
      yield* passUntil('24')
      yield* TestClock.adjust('1 day')
      yield* passUntil('24', '25')
    }),
  )
})
