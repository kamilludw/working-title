import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'spike-'))
const results = []
const check = async (name, run) => {
  try { results.push({ name, ok: true, detail: await run() }) }
  catch (e) { results.push({ name, ok: false, detail: String(e?.stack ?? e) }) }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }

process.parentPort.once('message', async ({ ports: [port] }) => {
  await check('runtime', () => {
    assert(process.type === 'utility', `process.type=${process.type}`)
    return `utilityProcess, electron ${process.versions.electron}, node ${process.versions.node}`
  })

  await check('node:sqlite on disk, WAL, transaction', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const file = join(dir, 'raw.db')
    const db = new DatabaseSync(file)
    const { journal_mode } = db.prepare('PRAGMA journal_mode=WAL').get()
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
    const insert = db.prepare('INSERT INTO t (v) VALUES (?)')
    const t0 = performance.now()
    db.exec('BEGIN'); for (let i = 0; i < 10_000; i++) insert.run(`row ${i}`); db.exec('COMMIT')
    const ms = Math.round(performance.now() - t0)
    db.close()
    const { n } = new DatabaseSync(file, { readOnly: true }).prepare('SELECT count(*) n FROM t').get()
    assert(journal_mode === 'wal' && n === 10_000, `${journal_mode} ${n}`)
    return `10k rows in ${ms} ms, reopened and read back`
  })

  await check('@effect/sql-sqlite-node', async () => {
    const { Effect } = await import('effect')
    const { SqliteClient } = await import('@effect/sql-sqlite-node')
    const program = Effect.gen(function* () {
      const sql = yield* SqliteClient.SqliteClient
      yield* sql`CREATE TABLE t (v TEXT)`
      yield* sql`INSERT INTO t ${sql.insert({ v: 'effect' })}`
      return yield* sql`SELECT v FROM t`
    })
    const rows = await Effect.runPromise(program.pipe(Effect.provide(SqliteClient.layer({ filename: join(dir, 'effect.db') }))))
    assert(rows[0]?.v === 'effect', JSON.stringify(rows))
    return 'create, insert, select through SqliteClient.layer'
  })

  await check('node-pty: tty, input, resize, exit code', async () => {
    const pty = (await import('node-pty')).default
    const p = pty.spawn('/bin/sh', [], { cols: 80, rows: 24, cwd: dir, env: { PATH: '/usr/bin:/bin', PS1: '$ ' } })
    let out = ''
    p.onData((d) => { out += d })
    const exit = new Promise((res) => p.onExit(res))
    p.resize(123, 45)
    p.write('test -t 0 && echo is-a-"tty"; stty size; exit 7\n')
    const { exitCode } = await exit
    assert(out.includes('is-a-tty') && out.includes('45 123') && exitCode === 7, `${exitCode} ${JSON.stringify(out)}`)
    return 'all as expected'
  })

  await check('node-pty: kill long-running child', async () => {
    const pty = (await import('node-pty')).default
    const p = pty.spawn('/bin/sleep', ['60'], {})
    const exit = new Promise((res) => p.onExit(res))
    p.kill()
    await exit
    let alive = true
    try { process.kill(p.pid, 0) } catch { alive = false }
    assert(!alive, 'still alive')
    return 'no orphan'
  })

  rmSync(dir, { recursive: true, force: true })
  port.postMessage(results)
})
