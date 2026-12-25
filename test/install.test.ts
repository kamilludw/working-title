import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'install-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('installing the app', () => {
  it('gets what the lockfile names before it builds, as an update may need more', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    assert.deepStrictEqual(scripts['install-app'].split(' && '), [
      'pnpm install --frozen-lockfile',
      'pnpm run package',
      'sh scripts/install.sh',
    ])
  })

  it('is refused in a terminal of the app that would be replaced', () => {
    // A shell that goes by the name of the app, with the script as its child.
    const { status, stderr } = spawnSync('/bin/sh', ['-c', 'sh scripts/install.sh "$0"; exit $?', dir], {
      argv0: join(dir, 'Hearthside.app/Contents/MacOS/Hearthside'),
      encoding: 'utf8',
    })
    assert.include(stderr, 'Hearthside is running')
    assert.strictEqual(status, 1)
  })
})
