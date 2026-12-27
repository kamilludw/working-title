import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Store } from '../src/backend/Store.ts'

let home: string
let data: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'go-back-'))
  data = join(home, 'Library/Application Support/Hearthside')
  mkdirSync(data, { recursive: true })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const readme = readFileSync('README.md', 'utf8')
const steps = /```sh\n(cd [^`]*cp (data\.db\.\d+) data\.db [^`]*)```/.exec(readme)
const mending = /```sh\n(cd [^`]*data\.db\.day-[^`]*)```/.exec(readme)
const run = (block: RegExpExecArray | null) =>
  spawnSync('/bin/zsh', ['-f', '-c', block?.[1] ?? 'exit 1'], { env: { ...process.env, HOME: home } })
const goBack = () => run(steps)

const chats = (path: string) => {
  const db = new DatabaseSync(path)
  const names = db
    .prepare('SELECT name FROM chat')
    .all()
    .map(({ name }) => name)
  db.close()
  return names
}

/** The databases that the steps kept, wherever they put them. */
const kept = () =>
  readdirSync(data, { recursive: true, encoding: 'utf8' })
    .filter((path) => path !== 'data.db' && path.endsWith('.db'))
    .map((path) => chats(join(data, path)))

/** Leaves the files as a killed app does: the last chat is only in the -wal file. */
const killedApp = () => {
  const live = join(home, 'live.db')
  const db = new DatabaseSync(live)
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE chat (name TEXT); INSERT INTO chat VALUES ('old')")
  db.exec(`CREATE TABLE schedules (since INTEGER NOT NULL); INSERT INTO schedules VALUES (1);
    CREATE TABLE threads (queue TEXT NOT NULL);
    INSERT INTO threads VALUES ('[]'), ('[{"id":"a","text":"Go on, “now”","at":5},{"id":"b","text":"Then this"}]');
    CREATE TABLE care (pullRequest TEXT); INSERT INTO care VALUES (NULL), ('{"number":12,"since":5,"seen":["a"]}')`)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  copyFileSync(live, join(data, steps?.[2] ?? ''))
  db.exec("INSERT INTO chat VALUES ('later')")
  copyFileSync(live, join(data, 'data.db'))
  copyFileSync(`${live}-wal`, join(data, 'data.db-wal'))
  db.close()
}

describe('the steps in the README to go back to an older build', () => {
  it('keep the chats that a killed app had not yet written to the database itself', () => {
    killedApp()
    goBack()
    assert.deepStrictEqual(chats(join(data, 'data.db')), ['old'])
    assert.deepStrictEqual(kept(), [['old', 'later']])
  })

  it('keep the later chats when they are run again', () => {
    killedApp()
    // Without a -wal file, as after a normal quit.
    chats(join(data, 'data.db'))
    assert.isFalse(existsSync(join(data, 'data.db-wal')))
    goBack()
    goBack()
    assert.deepStrictEqual(chats(join(data, 'data.db')), ['old'])
    assert.deepInclude(kept(), ['old', 'later'])
  })

  it('run nothing a second time that was due since', () => {
    killedApp()
    const before = Date.now()
    goBack()
    const db = new DatabaseSync(join(data, 'data.db'))
    const [schedule] = db.prepare('SELECT since FROM schedules').all()
    const queues = db.prepare('SELECT queue FROM threads').all()
    const care = db.prepare('SELECT pullRequest FROM care').all()
    db.close()
    assert.closeTo(Number(schedule?.since), before, 60_000)
    assert.deepStrictEqual(
      care.map(({ pullRequest }) => JSON.parse(String(pullRequest))),
      [null, { number: 12, since: null, seen: ['a'] }],
    )
    assert.deepStrictEqual(
      queues.map(({ queue }) => JSON.parse(String(queue))),
      [
        [],
        [
          { id: 'a', text: 'Go on, “now”' },
          { id: 'b', text: 'Then this' },
        ],
      ],
    )
  })
})

describe('the steps in the README for a damaged database', () => {
  const HOUR = 3_600_000
  const inData = (name: string) => join(data, name)
  /** A copy as this build makes it, with a chat of that name and what it would still do. */
  const copyOf = async (day: string, name: string) => {
    const path = inData(`data.db.day-${day}`)
    await Effect.runPromise(Effect.scoped(Layer.build(Store.layer(path))))
    const db = new DatabaseSync(path)
    // The copies that the app makes are in one file.
    db.exec(`PRAGMA journal_mode = DELETE; INSERT INTO projects (id, name, path) VALUES ('p', 'shop', '/shop')`)
    for (const id of ['past', 'future']) {
      db.prepare('INSERT INTO threads (id, projectId, title, queue) VALUES (?, ?, ?, ?)').run(
        id,
        'p',
        name,
        '[{"id":"a","text":"Go on, “now”","at":5}]',
      )
      const at = Date.now() + (id === 'past' ? -HOUR : HOUR)
      db.prepare('INSERT INTO follow_ups (threadId, text, at) VALUES (?, ?, ?)').run(id, 'deploy it', at)
    }
    db.exec(`INSERT INTO schedules (id, projectId, name, message, account, permission, "when", "on", since)
        VALUES ('s', 'p', 'Checks', 'Look', 'claude', 'ask', '{}', 1, 1);
      INSERT INTO care (threadId, fixingSince, pullRequest, owedSince)
        VALUES ('past', 5, '{"number":12,"since":5,"seen":["a"]}', 'm'), ('future', NULL, NULL, NULL)`)
    db.close()
  }
  const damage = () => {
    for (const name of ['data.db', 'data.db-wal', 'data.db-shm']) writeFileSync(inData(name), `broken ${name}`)
  }
  const mend = () => run(mending).status
  const damaged = () => readdirSync(data).filter((name) => name.startsWith('damaged-'))

  it('put the newest whole copy back, keep the damaged files, and run nothing a second time', async () => {
    await copyOf('2026-12-31', 'older')
    await copyOf('2027-01-01', 'newest')
    // The Mac lost power in the middle of it, and an older build left its own.
    for (const name of ['data.db.day-2027-01-02.part', 'data.db.24']) writeFileSync(inData(name), 'not whole')
    damage()
    const before = Date.now()
    assert.strictEqual(mend(), 0)

    const [folder = ''] = damaged()
    assert.deepStrictEqual(readdirSync(inData(folder)).sort(), ['data.db', 'data.db-shm', 'data.db-wal'])
    assert.strictEqual(readFileSync(inData(join(folder, 'data.db')), 'utf8'), 'broken data.db')
    assert.isFalse(existsSync(inData('data.db-wal')))
    // It opens in the app.
    await Effect.runPromise(Effect.scoped(Layer.build(Store.layer(inData('data.db')))))
    const db = new DatabaseSync(inData('data.db'))
    const all = (sql: string) => db.prepare(sql).all()
    assert.deepStrictEqual(
      all('SELECT title, queue FROM threads').map(({ title, queue }) => [title, JSON.parse(String(queue))]),
      [1, 2].map(() => ['newest', [{ id: 'a', text: 'Go on, “now”' }]]),
    )
    assert.deepStrictEqual(
      all('SELECT threadId FROM follow_ups').map(({ threadId }) => threadId),
      ['future'],
    )
    assert.closeTo(Number(all('SELECT since FROM schedules')[0]?.since), before, 60_000)
    assert.deepStrictEqual(
      all('SELECT owedSince, pullRequest FROM care ORDER BY rowid').map(({ owedSince, pullRequest }) => [
        owedSince,
        JSON.parse(String(pullRequest)),
      ]),
      [
        [null, { number: 12, since: null, seen: ['a'] }],
        [null, null],
      ],
    )
    db.close()
  })

  it('change nothing when there is no copy, or one that can’t be made ready', () => {
    assert.isNotNull(mending)
    damage()
    assert.notStrictEqual(mend(), 0)
    assert.deepStrictEqual(readdirSync(data).sort(), ['data.db', 'data.db-shm', 'data.db-wal'])
    writeFileSync(inData('data.db.day-2027-01-01'), 'broken too')
    assert.notStrictEqual(mend(), 0)
    assert.strictEqual(readFileSync(inData('data.db'), 'utf8'), 'broken data.db')
    assert.isTrue(existsSync(inData('data.db-wal')))
  })
})
