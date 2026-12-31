import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer, Schedule, type Scope } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import * as ClaudeDriver from '../src/backend/claude/ClaudeDriver.ts'
import * as CodexDriver from '../src/backend/codex/CodexDriver.ts'
import type { ProviderError } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { FolderEnv, LoginEnv, ShellAnswer } from '../src/backend/LoginEnv.ts'
import { soon } from './soon.ts'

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
        const answer = yield* ShellAnswer
        assert.deepStrictEqual(yield* Effect.all([fromStartup, fromStartup], { concurrency: 2 }), [
          undefined,
          undefined,
        ])
        assert.strictEqual(yield* answer, 'awaited')
        writeFileSync(join(dir, 'shell.go'), '')
        yield* eventually
        assert.strictEqual(yield* answer, 'given')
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
        const answer = yield* ShellAnswer
        yield* answer.pipe(
          Effect.filterOrFail((now) => now === 'failed'),
          Effect.retry(Schedule.spaced('20 millis')),
          soon,
        )
        for (let i = 0; i < 5; i++) yield* fromStartup
        assert.strictEqual(runs(), 1)
        yield* eventually
        assert.strictEqual(runs(), 2)
      }).pipe(Effect.provide(layer(3_000)))
    }),
  )

  describe('once a startup file has changed', () => {
    const SOURCED = '[ -e "$HOME/.zshrc" ] && . "$HOME/.zshrc"; exec /bin/sh -c "$2"'
    const change = (value: string, file = '.zshrc') => writeFileSync(join(dir, file), `export FROM_STARTUP=${value}\n`)
    const tells = (value: string | undefined) =>
      fromStartup.pipe(
        Effect.filterOrFail((now) => now === value),
        Effect.retry(Schedule.spaced('20 millis')),
        soon,
      )
    const layer = Layer.fresh(LoginEnv.layerWith({ wait: 20_000, limit: 20_000, rest: 50 })).pipe(
      Layer.provide(NodeServices.layer),
    )

    it.live('is asked again in the background, and only then', () =>
      Effect.gen(function* () {
        change('old')
        const runs = shell(`[ -e "$0.slow" ] && until [ -e "$0.go" ]; do sleep 0.05; done; ${SOURCED}`)
        yield* Effect.gen(function* () {
          yield* tells('old')
          for (let i = 0; i < 5; i++) yield* Effect.andThen(Effect.sleep('60 millis'), fromStartup)
          assert.strictEqual(runs(), 1)

          writeFileSync(join(dir, 'shell.slow'), '')
          change('newer')
          yield* fromStartup
          yield* Effect.suspend(() => (runs() === 2 ? Effect.void : Effect.fail('not yet'))).pipe(
            Effect.retry(Schedule.spaced('20 millis')),
            soon,
          )
          assert.strictEqual(yield* fromStartup, 'old')
          writeFileSync(join(dir, 'shell.go'), '')
          yield* tells('newer')
          rmSync(join(dir, '.zshrc'))
          yield* tells(undefined)
          assert.strictEqual(runs(), 3)
        }).pipe(Effect.provide(layer))
      }),
    )

    it.live('keeps the old answer when the file is broken, until it changes once more', () =>
      Effect.gen(function* () {
        change('old')
        const runs = shell(
          `[ -e "$HOME/.zshrc" ] && . "$HOME/.zshrc"; [ "$FROM_STARTUP" = broken ] && exit 1; ${SOURCED}`,
        )
        yield* Effect.gen(function* () {
          yield* tells('old')
          change('broken')
          for (let i = 0; i < 10; i++) yield* Effect.andThen(Effect.sleep('60 millis'), fromStartup)
          assert.strictEqual(yield* fromStartup, 'old')
          assert.strictEqual(yield* yield* ShellAnswer, 'given')
          assert.strictEqual(runs(), 2)
          change('mended')
          yield* tells('mended')
        }).pipe(Effect.provide(layer))
      }),
    )

    it.live('looks where the shell has them', () =>
      Effect.gen(function* () {
        mkdirSync(join(dir, 'zsh'))
        change('old', 'zsh/.zshrc')
        const runs = shell('export ZDOTDIR="$HOME/zsh"; . "$ZDOTDIR/.zshrc"; exec /bin/sh -c "$2"')
        yield* Effect.gen(function* () {
          yield* tells('old')
          for (let i = 0; i < 5; i++) yield* Effect.andThen(Effect.sleep('60 millis'), fromStartup)
          assert.strictEqual(runs(), 1)
          change('newer', 'zsh/.zshrc')
          yield* tells('newer')
        }).pipe(Effect.provide(layer))
      }),
    )

    it.live('looks at the .zshenv in HOME that says where the others are', () =>
      Effect.gen(function* () {
        const zshenv = (value: string) =>
          writeFileSync(join(dir, '.zshenv'), `export ZDOTDIR="$HOME/zsh" FROM_STARTUP=${value}\n`)
        zshenv('old')
        shell('. "$HOME/.zshenv"; exec /bin/sh -c "$2"')
        yield* Effect.gen(function* () {
          yield* tells('old')
          zshenv('newer')
          yield* tells('newer')
        }).pipe(Effect.provide(layer))
      }),
    )

    it.live('is also what a folder gets', () =>
      Effect.gen(function* () {
        const shop = join(dir, 'shop')
        mkdirSync(join(shop, '.git'), { recursive: true })
        writeFileSync(join(shop, '.nvmrc'), '20')
        change('old')
        shell(SOURCED)
        yield* Effect.gen(function* () {
          const inShop = Effect.flatMap(FolderEnv, (folderEnv) => folderEnv(shop))
          yield* tells('old')
          assert.strictEqual((yield* inShop).FROM_STARTUP, 'old')
          change('newer')
          yield* tells('newer')
          assert.strictEqual((yield* inShop).FROM_STARTUP, 'newer')
        }).pipe(Effect.provide(layer))
      }),
    )
  })
})

describe('the environment of a folder', () => {
  let shop: string
  const write = (path: string, text = '') => {
    const file = join(shop, path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, text)
  }
  const { PATH } = process.env
  beforeEach(() => {
    dir = realpathSync(dir)
    shop = join(dir, 'shop')
    write('.git/HEAD')
    process.env.PATH = `${dir}:${PATH}`
    // Like one with a hook that looks for .nvmrc when it starts.
    process.env.SHELL = script(
      'shell',
      `echo "$PWD" >> "$0.runs"; export NODE="$(cat .nvmrc 2>/dev/null)"; [ "$NODE" = slow ] && sleep 60; exec /bin/sh -c "$2"`,
    )
  })
  afterEach(() => {
    process.env.PATH = PATH
  })
  // One that is stopped early may not have begun.
  const runsIn = (folder: string) =>
    (existsSync(join(dir, 'shell.runs')) ? readFileSync(join(dir, 'shell.runs'), 'utf8') : '')
      .split('\n')
      .filter((line) => line === folder).length
  const envOf = (folder: string) => Effect.flatMap(FolderEnv, (folderEnv) => folderEnv(folder))
  const layer = (wait: number, limit = 60_000) =>
    Layer.fresh(LoginEnv.layerWith({ wait, limit })).pipe(Layer.provide(NodeServices.layer))

  it.live('is what the shell tells there, asked once per version', () =>
    Effect.gen(function* () {
      yield* yield* LoginEnv
      const web = join(shop, 'web')
      write('web/a.txt')
      // Not of the home folder, which counts everywhere.
      writeFileSync(join(dir, '.tool-versions'), '')
      assert.deepStrictEqual(yield* envOf(web), {})
      assert.strictEqual(runsIn(web), 0)

      write('web/.nvmrc', '20')
      const [one, two] = yield* Effect.all([envOf(web), envOf(web)], { concurrency: 2 })
      assert.deepStrictEqual([one.NODE, two.NODE, (yield* envOf(web)).NODE], ['20', '20', '20'])
      assert.strictEqual(runsIn(web), 1)
      write('web/.nvmrc', '22.1')
      assert.strictEqual((yield* envOf(web)).NODE, '22.1')
      write('.node-version')
      yield* envOf(web)
      assert.strictEqual(runsIn(web), 3)

      // A stranger's.
      write('.git/hearthside-fork')
      assert.deepStrictEqual(yield* envOf(web), {})
    }).pipe(Effect.provide(layer(20_000))),
  )

  it.live('has the version of an .nvmrc, also when the shell doesn’t switch by itself', () =>
    Effect.gen(function* () {
      const web = join(shop, 'web')
      write('web/a.txt')
      write('.nvmrc', '20')
      // As nvm does it: by a function, which only looks for the file when it is told to.
      const nvm = 'nvm() { [ "$1" = use ] && echo "Now using" && export NODE="$(cat ../.nvmrc)"; }; '
      process.env.SHELL = script('shell', `export NODE=26; exec /bin/sh -c '${nvm}'"$2"`)
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* yield* LoginEnv).NODE, '26')
        assert.strictEqual((yield* envOf(web)).NODE, '20')
      }).pipe(Effect.provide(layer(20_000)))
    }),
  )

  it.live('stays with the usual version when nvm doesn’t have that of the .nvmrc', () =>
    Effect.gen(function* () {
      write('.nvmrc', '20')
      process.env.SHELL = script('shell', `export NODE=26; exec /bin/sh -c 'nvm() { return 3; }; '"$2"`)
      assert.strictEqual((yield* envOf(shop).pipe(Effect.provide(layer(20_000)))).NODE, '26')
    }),
  )

  it.live('has what direnv allows, as it is now', () =>
    Effect.gen(function* () {
      write('.envrc')
      assert.isUndefined((yield* envOf(shop)).KEY)
      // It says nothing on its output for a file that isn't allowed.
      script('direnv', `[ -e "${dir}/allowed" ] || exit 1; echo '{"KEY":"'$(cat "${dir}/allowed")'","NODE":null}'`)
      assert.strictEqual((yield* envOf(shop)).NODE, '')
      assert.isUndefined((yield* envOf(shop)).KEY)
      for (const value of ['one', 'two']) {
        writeFileSync(join(dir, 'allowed'), value)
        const env = yield* envOf(shop)
        assert.strictEqual(env.KEY, value)
        assert.isTrue('NODE' in env && env.NODE === undefined)
      }
      assert.strictEqual(runsIn(shop), 1)
    }).pipe(Effect.provide(layer(20_000))),
  )

  it.live('does not repeat what the app itself was started with', () =>
    Effect.gen(function* () {
      write('.nvmrc', '20')
      write('.envrc')
      script('direnv', `echo '{"npm_config_registry":"theirs"}'`)
      const env = yield* envOf(shop)
      assert.strictEqual(env.NODE, '20')
      assert.notProperty(env, 'npm_config_cache')
      assert.strictEqual(env.npm_config_registry, 'theirs')
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          Effect.acquireRelease(
            Effect.sync(() => {
              process.env.npm_config_cache = 'ours'
            }),
            () => Effect.sync(() => delete process.env.npm_config_cache),
          ).pipe(Effect.as(layer(20_000))),
        ),
      ),
    ),
  )

  it.live('is asked for again after somebody who waited for it was stopped', () =>
    Effect.gen(function* () {
      write('.nvmrc', '20')
      process.env.SHELL = script(
        'shell',
        `[ -e '${dir}/go' ] || { touch '${dir}/asked'; sleep 60; }; export NODE=20; exec /bin/sh -c "$2"`,
      )
      yield* Effect.gen(function* () {
        const first = yield* Effect.forkChild(envOf(shop))
        yield* Effect.sync(() => existsSync(join(dir, 'asked'))).pipe(
          Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }),
        )
        writeFileSync(join(dir, 'go'), '')
        yield* Fiber.interrupt(first)
        assert.strictEqual((yield* envOf(shop)).NODE, '20')
      }).pipe(Effect.provide(layer(20_000)))
    }),
  )

  it.live('is not waited for long, and only once', () =>
    Effect.gen(function* () {
      write('.nvmrc', 'slow')
      const start = performance.now()
      for (let i = 0; i < 5; i++) assert.deepStrictEqual(yield* envOf(shop), {})
      assert.isBelow(performance.now() - start, 15_000)
      assert.isAtMost(runsIn(shop), 1)
    }).pipe(Effect.provide(layer(1_000))),
  )

  it.live('does not wait for a slow .envrc again', () =>
    Effect.gen(function* () {
      write('.envrc')
      script('direnv', `echo x >> "$0.runs"; sleep 60`)
      for (let i = 0; i < 3; i++) assert.strictEqual((yield* envOf(shop)).NODE, '')
      assert.strictEqual(readFileSync(join(dir, 'direnv.runs'), 'utf8'), 'x\n')
    }).pipe(Effect.provide(layer(20_000))),
  )

  it.live('asks a slow .envrc again later, as it may be ready by then', () =>
    Effect.gen(function* () {
      write('.envrc')
      script('direnv', 'sleep 60')
      assert.isUndefined((yield* envOf(shop)).KEY)
      script('direnv', `echo '{"KEY":"x"}'`)
      yield* envOf(shop).pipe(
        Effect.filterOrFail(({ KEY }) => KEY === 'x'),
        Effect.retry(Schedule.spaced('50 millis')),
        Effect.timeout('20 seconds'),
      )
    }).pipe(Effect.provide(layer(10_000, 500))),
  )
})

type Answer = typeof ShellAnswer.Service extends Effect.Effect<infer A> ? A : never

describe('an agent that is not found', () => {
  it.live('is not to be installed when the login shell has not told where to look', () =>
    Effect.gen(function* () {
      const told = Effect.fnUntraced(function* (answer: Answer) {
        const config = {
          cwd: dir,
          whose: 'own' as const,
          home: null,
          resume: null,
          title: 'Mend it',
          permission: 'ask' as const,
          grants: [],
          tools: null,
        }
        return yield* Effect.gen(function* () {
          const claude = yield* ClaudeDriver.make(join(dir, 'bridges'))
          const errors = [claude.start(config), claude.status(null), claude.models(dir, null)].map((asked) =>
            Effect.map(
              Effect.flip(Effect.scoped<unknown, ProviderError, Scope.Scope>(asked)),
              ({ message }) => message,
            ),
          )
          return [...new Set(yield* Effect.all(errors))]
        }).pipe(
          Effect.provide(
            AgentProcesses.layer(join(dir, 'agents')).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(Exec.layer),
              Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed({ PATH: dir, HOME: dir }))),
              Layer.provideMerge(Layer.succeed(ShellAnswer, Effect.succeed(answer))),
            ),
          ),
        )
      })
      assert.deepStrictEqual(yield* told('given'), [
        'Claude was not found. Install Claude Code or the Claude desktop app, then try again.',
      ])
      const awaited = 'Claude was not found yet, as your login shell has not answered. Try again in a moment.'
      assert.deepStrictEqual(yield* told('awaited'), [awaited])
      assert.deepStrictEqual(yield* told('failed'), [
        'Claude was not found, and your login shell did not tell its PATH. Try again, or see Settings → Health.',
      ])
      // The shell may know a newer one, unless it failed.
      script('claude', 'echo 1.0.0')
      assert.deepStrictEqual(yield* told('awaited'), [awaited])
      assert.include((yield* told('failed'))[0], 'Claude is too old')
    }),
  )
})

describe('a conversation that an agent can’t find', () => {
  const lost = Effect.fnUntraced(function* (answer: Answer, later = answer) {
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
  *thread/goal/get*) echo '{"id":2,"error":{"code":1,"message":"thread not found: x"}}';;
  *thread/resume*) echo '{"id":3,"error":{"code":1,"message":"no rollout found for thread id x"}}';;
esac; done`,
    )
    let now = answer
    const config = {
      cwd: dir,
      whose: 'own' as const,
      home: null,
      resume: 'x',
      title: 'Mend it',
      permission: 'ask' as const,
      grants: [],
      tools: null,
    }
    return yield* Effect.gen(function* () {
      const claude = yield* ClaudeDriver.make(join(dir, 'bridges'))
      const codex = yield* CodexDriver.make(null)
      return [yield* Effect.flip(claude.start(config)), yield* Effect.flip(codex.start(config))]
    }).pipe(
      Effect.scoped,
      Effect.provide(
        AgentProcesses.layer(join(dir, 'agents')).pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Exec.layer),
          Layer.provideMerge(
            Layer.succeed(
              LoginEnv,
              Effect.sync(() => {
                now = later
                return { PATH: `${dir}:/usr/bin:/bin`, HOME: dir }
              }),
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(
              ShellAnswer,
              Effect.sync(() => now),
            ),
          ),
        ),
      ),
    )
  })

  it.live('is only lost when the agent looked where the login shell says', () =>
    Effect.gen(function* () {
      // Also when it answered while the agent waited for it. One that fails will never tell another folder.
      for (const answers of [
        ['given', 'given'],
        ['awaited', 'given'],
        ['failed', 'failed'],
      ] as const)
        assert.deepStrictEqual(
          (yield* lost(answers[0], answers[1])).map(({ isLost }) => isLost),
          [true, true],
          answers.join(),
        )
      for (const { isLost, message } of yield* lost('awaited')) {
        assert.isUndefined(isLost)
        assert.include(message, 'login shell has not answered')
      }
    }),
  )
})
