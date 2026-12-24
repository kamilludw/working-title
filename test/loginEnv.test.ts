import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer, Schedule } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import * as ClaudeDriver from '../src/backend/claude/ClaudeDriver.ts'
import * as CodexDriver from '../src/backend/codex/CodexDriver.ts'
import { LoginEnv, ShellAnswered } from '../src/backend/LoginEnv.ts'

let dir: string
const { HOME, SHELL } = process.env
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'login-'))
  process.env.HOME = dir
})
afterEach(() => {
  process.env.HOME = HOME
  process.env.SHELL = SHELL
  rmSync(dir, { recursive: true, force: true })
})
const script = (name: string, body: string) => {
  const file = join(dir, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

describe('LoginEnv', () => {
  const ANSWER = 'export FROM_STARTUP=yes; exec /bin/sh -c "$2"'
  /** Counts how often it was started. */
  const shell = (body: string) => {
    process.env.SHELL = script('shell', `echo x >> "$0.runs"\n${body}`)
    return () => readFileSync(join(dir, 'shell.runs'), 'utf8').trim().split('\n').length
  }
  const layer = (limit: number) =>
    Layer.fresh(LoginEnv.layerWith({ wait: 100, limit })).pipe(Layer.provide(NodeServices.layer))
  const fromStartup = Effect.gen(function* () {
    const env = yield* yield* LoginEnv
    return env.FROM_STARTUP
  })
  const eventually = fromStartup.pipe(
    Effect.filterOrFail((value) => value === 'yes'),
    Effect.retry(Schedule.spaced('20 millis')),
    Effect.timeout('20 seconds'),
  )

  it.live('gives a slow shell’s answer to whoever asks once it is there', () =>
    Effect.gen(function* () {
      const runs = shell(`until [ -e "$0.go" ]; do sleep 0.05; done; ${ANSWER}`)
      yield* Effect.gen(function* () {
        const hasAnswered = yield* ShellAnswered
        assert.deepStrictEqual(yield* Effect.all([fromStartup, fromStartup], { concurrency: 2 }), [
          undefined,
          undefined,
        ])
        assert.isFalse(yield* hasAnswered)
        writeFileSync(join(dir, 'shell.go'), '')
        yield* eventually
        assert.isTrue(yield* hasAnswered)
        assert.strictEqual(runs(), 1)
      }).pipe(Effect.provide(layer(60_000)))
    }),
  )

  it.live('asks a shell that failed again, but not all the time', () =>
    Effect.gen(function* () {
      const runs = shell(`[ -e "$0.failed" ] || { touch "$0.failed"; echo rubbish; exit; }; ${ANSWER}`)
      yield* Effect.gen(function* () {
        yield* Effect.suspend(() =>
          existsSync(join(dir, 'shell.failed')) ? Effect.void : Effect.fail('not yet'),
        ).pipe(Effect.retry(Schedule.spaced('20 millis')))
        for (let i = 0; i < 5; i++) yield* fromStartup
        assert.strictEqual(runs(), 1)
        yield* eventually
        assert.strictEqual(runs(), 2)
      }).pipe(Effect.provide(layer(3_000)))
    }),
  )
})

describe('a conversation that an agent can’t find', () => {
  const lost = Effect.fnUntraced(function* (hasAnswered: boolean) {
    script(
      'claude',
      `[ "$1" = --version ] && { echo 99.0.0; exit; }; echo 'No conversation found with session ID: x' >&2; exit 1`,
    )
    script(
      'codex',
      `[ "$1" = --version ] && { echo 99.0.0; exit; }
while read line; do case "$line" in
  *'"initialize"'*) echo '{"id":0,"result":{}}';;
  *account/read*) echo '{"id":1,"result":{"account":null,"requiresOpenaiAuth":false}}';;
  *thread/resume*) echo '{"id":2,"error":{"code":1,"message":"no rollout found for thread id x"}}';;
esac; done`,
    )
    const config = { cwd: dir, home: null, resume: 'x', permission: 'ask' as const, grants: [] }
    return yield* Effect.gen(function* () {
      const claude = yield* ClaudeDriver.make(join(dir, 'bridges'))
      const codex = yield* CodexDriver.make(null)
      return [yield* Effect.flip(claude.start(config)), yield* Effect.flip(codex.start(config))]
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AgentProcesses.layer(join(dir, 'agents')).pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir }))),
          Layer.provideMerge(Layer.succeed(ShellAnswered, Effect.succeed(hasAnswered))),
        ),
      ),
    )
  })

  it.live('is only lost when the agent looked where the login shell says', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        (yield* lost(true)).map(({ isLost }) => isLost),
        [true, true],
      )
      for (const { isLost, message } of yield* lost(false)) {
        assert.isUndefined(isLost)
        assert.include(message, 'login shell has not answered')
      }
    }),
  )
})
