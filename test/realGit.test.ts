import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from 'vitest'
import { makeRealGit } from '../src/backend/realGit.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'git-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const install = (bin: string) => {
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), '')
  chmodSync(join(bin, 'git'), 0o755)
  return join(bin, 'git')
}
const STAND_IN = { PATH: '/nowhere:/usr/bin:/bin' }

describe('the real git', () => {
  it('is used once it is known, for as long as it is there', () => {
    const real = install(join(dir, 'usr/bin'))
    const asked: Array<(tools: string) => void> = []
    const realGit = makeRealGit((_, tell) => asked.push(tell))
    assert.strictEqual(realGit(STAND_IN), 'git')
    assert.strictEqual(realGit(STAND_IN), 'git')
    assert.lengthOf(asked, 1)
    asked[0]?.(dir)
    assert.strictEqual(realGit(STAND_IN), real)
    rmSync(real)
    assert.strictEqual(realGit(STAND_IN), 'git')
  })

  it('is not looked for when the user has another one', () => {
    install(join(dir, 'own'))
    const realGit = makeRealGit(() => assert.fail('asked'))
    assert.strictEqual(realGit({ PATH: `${join(dir, 'own')}:/usr/bin` }), 'git')
    assert.strictEqual(realGit({ PATH: '/bin' }), 'git')
  })
})
