import { tmpdir } from 'node:os'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { Exec, type ExecOptions } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'

const Tools = Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))
const sh = (script: string, options: Partial<ExecOptions> = {}) =>
  Effect.flatMap(Exec, (exec) => exec.run('sh', ['-c', script], { cwd: tmpdir(), ...options }))

describe('Exec', () => {
  it.live('returns what a tool prints, as it comes and at the end, and how it ended', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const options = { input: 'in', env: { WHO: 'me' }, onOutput: (text: string) => heard.push(text) }
      const output = yield* sh('cat; printf "$WHO"; sleep 0.1; printf no >&2; exit 3', options)
      assert.deepStrictEqual(output, { code: 3, stdout: 'inme', stderr: 'no' })
      assert.strictEqual(heard.join(''), 'inmeno')
    }).pipe(Effect.provide(Tools)),
  )

  it.live('says why there is no answer', () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip((yield* Exec).run('no-such-tool', [], { cwd: tmpdir() }))
      assert.include(missing.message, 'could not be started')
      const started = Date.now()
      // One left behind in the background doesn't make it wait either.
      for (const script of ['sleep 9', 'sleep 9 &'])
        assert.include((yield* Effect.flip(sh(script, { timeout: 200 }))).message, 'took too long')
      assert.isBelow(Date.now() - started, 3_000)
      assert.include((yield* Effect.flip(sh('kill -9 $$'))).message, 'SIGKILL')
    }).pipe(Effect.provide(Tools)),
  )

  it.live('ends one that doesn’t want to stop', () =>
    Effect.gen(function* () {
      const started = Date.now()
      const stubborn = sh('trap "" TERM; while :; do sleep 1; done', { timeout: 200 })
      assert.include((yield* Effect.flip(stubborn)).message, 'took too long')
      assert.isBelow(Date.now() - started, 9_000)
    }).pipe(Effect.provide(Tools)),
  )

  it.live('is over when all it started is, once interrupted', () =>
    Effect.gen(function* () {
      const stubborn = `sh -c 'trap "" TERM; echo $$; while :; do sleep 0.1; done' & wait`
      const pid = yield* Deferred.make<number>()
      const onOutput = (text: string) => void Effect.runSync(Deferred.succeed(pid, Number(text)))
      const running = yield* Effect.forkChild(sh(stubborn, { onOutput }))
      const child = yield* Deferred.await(pid)
      yield* Fiber.interrupt(running)
      assert.throws(() => process.kill(child, 0))
    }).pipe(Effect.provide(Tools)),
  )
})
