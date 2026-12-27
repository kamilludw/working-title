import * as sync from 'node:fs'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Cause, Effect } from 'effect'
import { SqlClient } from 'effect/sql'
import { afterEach, assert, beforeEach, describe, it, vi } from 'vitest'
import { versionOf } from '../src/backend/files/content.ts'
import { rejected, saveText } from '../src/backend/files/files.ts'
import { replaceIn } from '../src/backend/files/replace.ts'
import { hadNoRoom, whyFailed } from '../src/backend/Store.ts'

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fs>()
  return { ...real, statfs: vi.fn(real.statfs), writeFile: vi.fn(real.writeFile) }
})
vi.mock('node:fs', async (original) => {
  const real = await original<typeof sync>()
  return { ...real, writeFileSync: vi.fn(real.writeFileSync) }
})

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'full-')))
})
afterEach(() => {
  vi.mocked(fs.statfs).mockReset()
  vi.mocked(fs.writeFile).mockReset()
  vi.mocked(sync.writeFileSync).mockReset()
  rmSync(dir, { recursive: true, force: true })
})
const isFull = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
const read = (path: string) => readFileSync(join(dir, path), 'utf8')
/** Returns its version. */
const write = (path: string, text: string) => {
  writeFileSync(join(dir, path), text)
  return versionOf(Buffer.from(text))
}
const why = (error: unknown) => rejected('a.txt')(error).message

describe('a full disk', () => {
  it('is noticed before the file is touched', async () => {
    const version = write('a.txt', 'old')
    vi.mocked(fs.statfs).mockResolvedValue({ bavail: 1, bsize: 4096 } as Awaited<ReturnType<typeof fs.statfs>>)
    const error = await saveText(dir, 'a.txt', 'new', version).catch((error) => error)
    assert.include(why(error), 'the disk is full')
    assert.strictEqual(read('a.txt'), 'old')
    assert.lengthOf(vi.mocked(fs.writeFile).mock.calls, 0)
  })

  it('leaves the old text when it fills up meanwhile', async () => {
    const version = write('a.txt', 'old')
    vi.mocked(fs.writeFile).mockImplementationOnce(async () => {
      writeFileSync(join(dir, 'a.txt'), '')
      throw isFull()
    })
    const error = await saveText(dir, 'a.txt', 'new', version).catch((error) => error)
    assert.include(why(error), 'the disk is full')
    assert.strictEqual(read('a.txt'), 'old')
    assert.strictEqual((await saveText(dir, 'a.txt', 'new', version))._tag, 'Saved')
    assert.strictEqual(read('a.txt'), 'new')
  })

  it('is told from other reasons why nothing starts', async () => {
    const failing = (statement: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`PRAGMA max_page_count = 1`
        return yield* Effect.flip(sql.unsafe(statement))
      }).pipe(Effect.provide(SqliteClient.layer({ filename: join(dir, 'data.db') })), Effect.runPromise)
    const full = await failing('CREATE TABLE a (b)')
    assert.isTrue(hadNoRoom(full, dir))
    assert.isTrue(hadNoRoom(new Error('It did not start.', { cause: full }), dir))
    const other = await failing('SELECT * FROM nothing')
    const before = readdirSync(dir)
    assert.isFalse(hadNoRoom(other, dir))
    assert.deepStrictEqual(readdirSync(dir), before)
    // The system may still speak of free megabytes then.
    vi.mocked(sync.writeFileSync).mockImplementationOnce(() => {
      throw isFull()
    })
    assert.isTrue(hadNoRoom(other, dir))
  })

  it('is told as such, wherever it was noticed', () => {
    const told = 'The disk is full. Free some space, then try again.'
    assert.strictEqual(whyFailed(Cause.die(isFull())), told)
    assert.strictEqual(whyFailed(Cause.fail(new Error('Not copied.', { cause: isFull() }))), told)
    assert.strictEqual(whyFailed(Cause.die(new Error('no luck'))), 'no luck')
  })

  it('ends a replacement in many files', async () => {
    const files = ['a.txt', 'b.txt', 'c.txt'].map((path) => ({ path, version: write(path, 'old'), changes: [] }))
    vi.mocked(fs.writeFile).mockRejectedValueOnce(isFull())
    const { done, refused } = await replaceIn(dir, files, (path, error) => rejected(path)(error).message)
    assert.deepStrictEqual(done, [])
    assert.deepStrictEqual(
      refused,
      files.map(({ path }) => ({ path, why: `${path} doesn’t fit: the disk is full.` })),
    )
  })
})
