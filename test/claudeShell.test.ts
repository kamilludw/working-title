import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { writeShell } from '../src/backend/claude/shell.ts'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'claude shell-')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const written = Effect.map(
  Effect.suspend(() => writeShell(join(dir, 'app'))),
  (file) => file ?? assert.fail('no file'),
)
/** Runs a command as Claude does: the file first, when there is one, then the command by `eval`. */
const run = (shell: string, file: string | null, command: string) =>
  spawnSync(shell, ['-c', `${file === null ? '' : `. '${file}'; `}eval "$1"`, 'claude', command], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: dir },
  })

describe('what runs before each command of Claude', () => {
  it.live('makes zsh hand on a pattern that fits no file, as bash does', () =>
    Effect.gen(function* () {
      mkdirSync(join(dir, 'src'))
      writeFileSync(join(dir, 'src/queue.ts'), 'sendLater()\n')
      mkdirSync(join(dir, 'app/[id]'), { recursive: true })
      writeFileSync(join(dir, 'app/[id]/page.tsx'), 'page\n')
      const file = yield* written
      for (const [command, output] of [
        ['grep -rn sendLater . --include=*.ts', './src/queue.ts:1:sendLater()\n'],
        ['cat app/[id]/page.tsx', 'page\n'],
        ['echo a[', 'a[\n'],
      ] as const) {
        assert.notStrictEqual(run('/bin/zsh', null, command).status, 0, command)
        const { status, stderr, stdout } = run('/bin/zsh', file, command)
        assert.deepStrictEqual({ status, stderr, stdout }, { status: 0, stderr: '', stdout: output }, command)
      }
      assert.strictEqual(run('/bin/zsh', file, 'echo src/*.ts').stdout, 'src/queue.ts\n')
    }),
  )

  it.live('says and changes nothing in bash', () =>
    Effect.gen(function* () {
      const { status, stderr, stdout } = run('/bin/bash', yield* written, 'true')
      assert.deepStrictEqual({ status, stderr, stdout }, { status: 0, stderr: '', stdout: '' })
    }),
  )

  it.live('is left out when it can’t be written', () =>
    Effect.gen(function* () {
      writeFileSync(join(dir, 'app'), '')
      assert.isNull(yield* writeShell(join(dir, 'app')))
    }),
  )
})
