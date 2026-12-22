import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer, Schedule } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import { makeLauncher } from '../src/backend/claude/process.ts'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import { LoginEnv } from '../src/backend/LoginEnv.ts'
import { CLAUDE, CODEX, locate } from '../src/backend/locate.ts'
import { load, memoryKey } from '../src/backend/SharedContext.ts'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'processes-')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const script = (name: string, body: string) => {
  const file = join(dir, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}
const processes = () => AgentProcesses.layer(join(dir, 'agents')).pipe(Layer.provideMerge(NodeServices.layer))

/** Answers `initialize`, starts a child of its own, and ignores polite requests to stop. */
const STUBBORN = `trap '' TERM
sleep 300 & echo $! > "$0.child"; echo $$ > "$0.pid"
read line; echo '{"id":0,"result":{}}'
while :; do sleep 1; done`

describe('agent processes', () => {
  it.live(
    'closing a session kills Codex and what it started',
    () =>
      Effect.gen(function* () {
        const binary = script('codex', STUBBORN)
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* AppServer.make(yield* AppServer.spawnTransport(binary, dir, { PATH: '/usr/bin:/bin' }))
            assert.strictEqual(readdirSync(join(dir, 'agents')).length, 1)
          }),
        )
        const pids = ['pid', 'child'].map((name) => Number(readFileSync(`${binary}.${name}`, 'utf8')))
        assert.deepStrictEqual(pids.map(alive), [false, false])
        assert.deepStrictEqual(readdirSync(join(dir, 'agents')), [])
      }).pipe(Effect.provide(processes())),
    10_000,
  )

  const launch = (binary: string) =>
    Effect.gen(function* () {
      const launcher = yield* makeLauncher
      const env = { PATH: '/usr/bin:/bin' }
      const child = launcher.spawn({ command: binary, args: [], cwd: dir, env, signal: new AbortController().signal })
      yield* launcher.track
      return { child, launcher }
    })
  const started = (binary: string) =>
    Effect.suspend(() => (existsSync(`${binary}.pid`) ? Effect.void : Effect.fail('not yet'))).pipe(
      Effect.retry({ schedule: Schedule.spaced('20 millis') }),
      Effect.timeout('3 seconds'),
    )

  it.live('closing a session lets Claude stop its own commands', () =>
    Effect.gen(function* () {
      const binary = script(
        'claude',
        `trap 'echo clean > "$0.clean"; exit 0' TERM\necho $$ > "$0.pid"\nwhile :; do sleep 0.1; done`,
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* launch(binary)
          yield* started(binary)
          assert.strictEqual(readdirSync(join(dir, 'agents')).length, 1)
        }),
      )
      assert.isTrue(existsSync(`${binary}.clean`))
      assert.isFalse(alive(Number(readFileSync(`${binary}.pid`, 'utf8'))))
      assert.deepStrictEqual(readdirSync(join(dir, 'agents')), [])
    }).pipe(Effect.provide(processes())),
  )

  it.live(
    'kills a Claude that ignores that, and keeps its last words',
    () =>
      Effect.gen(function* () {
        const binary = script('claude', `echo 'first' >&2; echo 'last words' >&2\n${STUBBORN}`)
        const { launcher } = yield* launch(binary)
        yield* started(binary)
        yield* launcher.kill
        assert.strictEqual(launcher.lastError(), 'last words')
        const pids = ['pid', 'child'].map((name) => Number(readFileSync(`${binary}.${name}`, 'utf8')))
        assert.deepStrictEqual(pids.map(alive), [false, false])
      }).pipe(Effect.scoped, Effect.provide(processes())),
    10_000,
  )

  it.live('says why Codex stopped', () =>
    Effect.gen(function* () {
      const binary = script('codex', 'echo "config is broken" >&2; exit 3')
      const error = yield* Effect.flip(
        Effect.flatMap(AppServer.spawnTransport(binary, dir, { PATH: '/usr/bin:/bin' }), AppServer.make),
      )
      assert.include(error.message, 'exit code 3')
      assert.include(error.message, 'config is broken')
    }).pipe(Effect.scoped, Effect.provide(processes())),
  )

  it.live(
    'kills leftovers of a crash, but never an unrelated process',
    () =>
      Effect.gen(function* () {
        const [orphan, stranger] = [0, 1].map(
          () => spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }).pid as number,
        ) as [number, number]
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const pid of [orphan, stranger]) if (alive(pid)) process.kill(pid, 'SIGKILL')
          }),
        )
        // Track the orphan for real, then restore the file its clean-up removes: that is what a crash leaves behind.
        const file = join(dir, 'agents', `${orphan}.json`)
        const saved = yield* Effect.gen(function* () {
          yield* (yield* AgentProcesses).track(orphan)
          return readFileSync(file, 'utf8')
        }).pipe(Effect.scoped, Effect.provide(processes()))
        writeFileSync(file, saved)
        writeFileSync(
          join(dir, 'agents', 'stranger.json'),
          JSON.stringify({ pid: stranger, started: 'long ago', recordedAt: Date.now() }),
        )
        writeFileSync(join(dir, 'agents', 'junk.json'), 'not json')

        yield* Effect.scoped(Layer.build(Layer.fresh(processes())))
        assert.isFalse(alive(orphan))
        assert.isTrue(alive(stranger))
      }),
    15_000,
  )
})

describe('finding Codex', () => {
  const PATHS = ['old', 'broken', 'new']
  it.live('takes the first one on PATH that is new enough', () =>
    Effect.gen(function* () {
      for (const name of PATHS) mkdirSync(join(dir, name))
      script('old/codex', 'echo codex-cli 0.100.0')
      script('broken/codex', 'exit 1')
      script('new/codex', 'echo codex-cli 0.200.0')
      const PATH = PATHS.map((name) => join(dir, name)).join(':')
      assert.strictEqual(yield* locate(CODEX, { PATH }), join(dir, 'new/codex'))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('finds the newest Claude inside the desktop app', () =>
    Effect.gen(function* () {
      const app = (version: string) =>
        `Library/Application Support/Claude/claude-code/${version}/hash/claude.app/Contents/MacOS`
      for (const version of ['2.1.99', '2.1.400', '2.1.1000']) {
        mkdirSync(join(dir, app(version)), { recursive: true })
        script(`${app(version)}/claude`, `echo '${version} (Claude Code)'`)
      }
      mkdirSync(join(dir, 'Library/Application Support/Claude/claude-code/.download'))
      assert.strictEqual(yield* locate(CLAUDE, { HOME: dir, PATH: '' }), join(dir, app('2.1.1000'), 'claude'))
      const error = yield* Effect.flip(locate(CLAUDE, { HOME: join(dir, 'nowhere'), PATH: '' }))
      assert.include(error.message, 'Claude was not found')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('does not wait for a background job that a startup file left behind', () =>
    Effect.gen(function* () {
      const shell = process.env.SHELL
      yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.SHELL = shell)))
      process.env.SHELL = script('shell', 'export FROM_STARTUP=yes\n(sleep 20 &)\nexec /bin/sh -c "$2"')
      const env = yield* LoginEnv.pipe(
        Effect.provide(Layer.fresh(LoginEnv.layer).pipe(Layer.provide(NodeServices.layer))),
        Effect.timeout('4 seconds'),
      )
      assert.strictEqual(env.FROM_STARTUP, 'yes')
    }),
  )

  it.live(
    'reads PATH from the login shell',
    () =>
      Effect.gen(function* () {
        const env = yield* LoginEnv
        assert.include(env.PATH, '/usr/bin')
        assert.strictEqual(env.HOME, homedir())
      }).pipe(Effect.provide(LoginEnv.layer.pipe(Layer.provide(NodeServices.layer)))),
    15_000,
  )
})

describe('~/.agents', () => {
  const realHome = process.env.HOME
  afterEach(() => {
    process.env.HOME = realHome
  })
  it.live('creates what is missing, keeps what exists, and shares memory between worktrees', () =>
    Effect.gen(function* () {
      process.env.HOME = join(dir, 'home')
      const agents = join(dir, 'home/.agents')
      const [repo, tree] = [join(dir, 'repo'), join(dir, 'tree')]
      const git = (...args: Array<string>) =>
        Effect.promise(
          () => new Promise<void>((done) => spawn('git', args, { stdio: 'ignore' }).on('exit', () => done())),
        )
      yield* git('init', '-q', repo)
      yield* git(
        '-C',
        repo,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      )
      yield* git('-C', repo, 'worktree', 'add', '-q', tree)

      const first = yield* load(repo)
      assert.strictEqual(first.memoryDir, join(agents, 'memory', memoryKey(repo)))
      writeFileSync(join(agents, 'AGENTS.md'), 'Global rule')
      writeFileSync(join(first.memoryDir, 'MEMORY.md'), '- a memory')
      const second = yield* load(tree)
      assert.strictEqual(second.memoryDir, first.memoryDir)
      assert.strictEqual(second.instructions, 'Global rule')
      assert.strictEqual(second.memoryIndex, '- a memory')

      writeFileSync(join(agents, 'mcp.json'), '{ "mcpServers": { "x": { "secret": "hunter2" } } }')
      const error = yield* Effect.flip(load(repo))
      assert.include(error.message, 'mcp.json is not valid')
      assert.notInclude(error.message, 'hunter2')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
