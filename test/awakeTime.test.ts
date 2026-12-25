import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'

const backend = new URL('../src/backend/', import.meta.url)
/** Says which of its limits of 3 seconds are over. */
const SCRIPT = `
import { Effect, Layer } from 'effect'
import { afterAwake, within } from '${new URL('awakeTime.ts', backend)}'
import { Exec } from '${new URL('Exec.ts', backend)}'
import { LoginEnv } from '${new URL('LoginEnv.ts', backend)}'
const say = (text) => console.log(text)
const Tools = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env))))
const slow = Effect.flatMap(Exec, (exec) => exec.run('sleep', ['60'], { cwd: '/', timeout: 3000 }))
Effect.runPromise(Effect.flip(slow).pipe(Effect.provide(Tools))).then(() => say('tool'))
Effect.runPromise(within(Effect.never, 3000, () => Effect.sync(() => say('effect'))))
afterAwake(3000, () => say('timer'))
say('started')
`

describe('limits', () => {
  it('don’t count while the Mac sleeps', async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', SCRIPT], {
      cwd: new URL('..', import.meta.url),
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    try {
      let said = ''
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        said += text
      })
      while (!said.includes('started')) await once(child.stdout, 'data')
      // As good as a sleep: it stands still, and the clock goes on.
      child.kill('SIGSTOP')
      await pause(4_000)
      child.kill('SIGCONT')
      await pause(1_000)
      assert.strictEqual(said, 'started\n')
      await once(child, 'close')
      assert.deepStrictEqual(said.trim().split('\n').sort(), ['effect', 'started', 'timer', 'tool'])
    } finally {
      child.kill('SIGKILL')
    }
  })
})
