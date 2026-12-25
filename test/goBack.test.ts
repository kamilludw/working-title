import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'

let home: string
let data: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'go-back-'))
  data = join(home, 'Library/Application Support/Hearthside')
  mkdirSync(data, { recursive: true })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const steps = /```sh\n(cd [^`]*cp (data\.db\.\d+) data\.db [^`]*)```/.exec(readFileSync('README.md', 'utf8'))
const goBack = () =>
  spawnSync('/bin/zsh', ['-f', '-c', steps?.[1] ?? 'exit 1'], { env: { ...process.env, HOME: home } })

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
