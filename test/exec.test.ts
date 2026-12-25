import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
      const options = { input: 'in', env: { WHO: 'me', HOME: undefined }, onOutput: (text: string) => heard.push(text) }
      const output = yield* sh('cat; printf "$WHO$(printenv HOME)"; sleep 0.1; printf no >&2; exit 3', options)
      assert.deepStrictEqual(output, { code: 3, stdout: 'inme', stderr: 'no' })
      assert.strictEqual(heard.join(''), 'inmeno')
    }).pipe(Effect.provide(Tools)),
  )

  it.live('says why there is no answer', () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip((yield* Exec).run('no-such-tool', [], { cwd: tmpdir() }))
      assert.include(missing.message, 'could not be started')
      const started = Date.now()
      assert.include((yield* Effect.flip(sh('sleep 60', { timeout: 200 }))).message, 'took too long')
      assert.isBelow(Date.now() - started, 30_000)
      assert.include((yield* Effect.flip(sh('kill -9 $$'))).message, 'SIGKILL')
      const { message } = yield* Effect.flip(sh('head -c 70000000 /dev/zero; sleep 9'))
      assert.strictEqual(message, 'sh said too much, and was stopped.')
    }).pipe(Effect.provide(Tools)),
  )

  it.live('says when it is the folder that may not be read, not the tool', () =>
    Effect.gen(function* () {
      const cwd = mkdtempSync(join(tmpdir(), 'exec-'))
      const tool = `${cwd}.txt`
      writeFileSync(tool, '')
      const { run } = yield* Exec
      assert.match((yield* Effect.flip(run(tool, [], { cwd }))).message, /EACCES/)
      chmodSync(cwd, 0o000)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          rmdirSync(cwd)
          rmSync(tool)
        }),
      )
      assert.strictEqual((yield* Effect.flip(run('ls', [], { cwd }))).message, 'You may not read this folder.')
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

  it.live('doesn’t wait for what a tool leaves running, nor ends it', () =>
    Effect.gen(function* () {
      const loud = 'while :; do echo more; sleep 0.05; done'
      for (const [left, code] of [
        ['sleep 30', 0],
        ['sleep 30', 3],
        [loud, 0],
      ] as const) {
        // The limit is for the tool itself.
        const output = yield* sh(`(${left}) & echo $!; exit ${code}`, { timeout: 3_000 })
        assert.strictEqual(output.code, code)
        const pid = Number(output.stdout.split('\n').find((line) => /^\d+$/.test(line)))
        // Long enough to print again, with nobody to hear it.
        yield* Effect.sleep('300 millis')
        assert.isTrue(process.kill(pid, 0))
        process.kill(pid, 'SIGKILL')
      }
    }).pipe(Effect.provide(Tools)),
  )

  it.live('has all of a long output', () =>
    Effect.gen(function* () {
      const { stdout } = yield* sh('head -c 20000000 /dev/zero | tr "\\0" x')
      assert.strictEqual(stdout.length, 20_000_000)
    }).pipe(Effect.provide(Tools)),
  )

  it.live('ends one that doesn’t want to stop', () =>
    Effect.gen(function* () {
      const stubborn = sh('trap "" TERM; while :; do sleep 1; done', { timeout: 200 })
      assert.include((yield* Effect.flip(stubborn)).message, 'took too long')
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
      // One that has ended stays listed until the system has cleaned up after it.
      const state = spawnSync('ps', ['-o', 'state=', '-p', String(child)], { encoding: 'utf8' }).stdout.trim()
      assert.match(state, /^(Z.*)?$/)
    }).pipe(Effect.provide(Tools)),
  )
})
