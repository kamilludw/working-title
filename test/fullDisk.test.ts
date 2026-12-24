import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it, vi } from 'vitest'
import { versionOf } from '../src/backend/files/content.ts'
import { rejected, saveText } from '../src/backend/files/files.ts'
import { replaceIn } from '../src/backend/files/replace.ts'

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fs>()
  return { ...real, statfs: vi.fn(real.statfs), writeFile: vi.fn(real.writeFile) }
})

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'full-')))
})
afterEach(() => {
  vi.mocked(fs.statfs).mockReset()
  vi.mocked(fs.writeFile).mockReset()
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
