import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Latch, Layer, Schedule, Scope, Stream, SubscriptionRef } from 'effect'
import { signalGroup } from '../src/backend/AgentProcesses.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type EnvChange, FolderEnv, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { makeOutputLog } from '../src/backend/terminal/outputLog.ts'
import { endTerminal, groupsOf, parseProcesses } from '../src/backend/terminal/processes.ts'
import { commandLine, justRecipes, makeTargets } from '../src/backend/terminal/projectCommands.ts'
import { terminalEnv, terminalHandlers } from '../src/backend/terminal/terminals.ts'
import { Ports } from '../src/backend/worktrees/Ports.ts'
import { pathsIn, placesIn } from '../src/renderer/terminal/text.ts'
import { type Message, type Place, ProjectId, ThreadId, type Workspace } from '../src/shared/domain.ts'
import { inCodeBlock } from '../src/shared/failure.ts'
import { type Command, type Terminal, type TerminalEvent, TerminalId, terminalsAt } from '../src/shared/rpc/terminal.ts'
import { pretending } from './agents.ts'

const SIZE = { cols: 80, rows: 24 }
const output = (data: string) => ({ _tag: 'Output', data }) as const
const LIVE = { _tag: 'Live' } as const
const RESTARTED = { _tag: 'Restarted', ...SIZE } as const

it('a chat keeps its terminals, also when they tell before it does that it moved to another project', () => {
  const [shop, till] = [ProjectId.make('shop'), ProjectId.make('till')]
  const chat = ThreadId.make('chat')
  const terminal = (id: string, projectId: ProjectId, threadId: ThreadId | null) => ({
    ...{ id: TerminalId.make(id), place: { projectId, threadId }, root: '/', command: null, name: id },
    state: { _tag: 'Running' as const },
  })
  const all = [terminal('moved', till, chat), terminal('till’s', till, null), terminal('shop’s', shop, null)]
  const namesAt = (place: Place) => terminalsAt(all, place).map(({ name }) => name)
  assert.deepStrictEqual(namesAt({ projectId: shop, threadId: chat }), ['moved'])
  assert.deepStrictEqual(namesAt({ projectId: till, threadId: chat }), ['moved'])
  assert.deepStrictEqual(namesAt({ projectId: shop, threadId: null }), ['shop’s'])
})

describe('output log', () => {
  const readAll = (reader: { next: () => TerminalEvent | null }) => {
    const events: Array<TerminalEvent> = []
    for (let event = reader.next(); event !== null; event = reader.next()) events.push(event)
    return events
  }

  it('replays everything in order, then tells what is new', () => {
    const log = makeOutputLog(1_000, SIZE)
    const early = log.reader()
    assert.deepStrictEqual(readAll(early), [RESTARTED, LIVE])
    const resized = { _tag: 'Resized', cols: 100, rows: 30 } as const
    for (const event of [output('one '), output('two'), resized, output('three')]) log.add(event)
    assert.deepStrictEqual(readAll(early), [output('one two'), resized, output('three')])
    const late = log.reader()
    assert.deepStrictEqual(readAll(late), [RESTARTED, output('one two'), resized, output('three'), LIVE])
    log.add({ _tag: 'Cleared' })
    assert.isAbove(late.unread(), 0)
    assert.deepStrictEqual(readAll(late), [{ _tag: 'Cleared' }])
    assert.strictEqual(late.unread(), 0)
  })

  it('leaves it to the first reader to answer what the program asks', () => {
    const log = makeOutputLog(1_000, SIZE)
    log.add(output('\x1b[c'))
    assert.deepStrictEqual(readAll(log.reader()), [RESTARTED, LIVE, output('\x1b[c')])
    assert.deepStrictEqual(readAll(log.reader()), [RESTARTED, output('\x1b[c'), LIVE])
  })

  it('keeps the end, from the beginning of a line, with the size and modes from before', () => {
    const log = makeOutputLog(100_000, SIZE)
    const slow = log.reader()
    readAll(slow)
    log.add(output('\x1b[?1049;25h\x1b[?25l'))
    log.add({ _tag: 'Resized', cols: 120, rows: 40 })
    for (let line = 0; line < 100_000; line++) log.add(output(`half\n${line} `))
    const [restarted, ...rest] = readAll(slow)
    assert.deepStrictEqual(restarted, { _tag: 'Restarted', cols: 120, rows: 40 })
    assert.deepStrictEqual(rest.pop(), LIVE)
    const text = rest.map((event) => (event._tag === 'Output' ? event.data : '')).join('')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminals are controlled by them.
    const [, first] = /^\x1b\[\?1049h\x1b\[\?25l(\d+) half\n/.exec(text) ?? []
    const lines = Array.from({ length: 100_000 - Number(first) }, (_, line) => `${line + Number(first)} `)
    assert.strictEqual(text.slice(text.indexOf(String(first))), lines.join('half\n'))
    assert.isAbove(text.length, 95_000)
    assert.isBelow(text.length, 145_000)
  })

  it('gives everyone each character once, however far they are', () => {
    const log = makeOutputLog(1_000_000, SIZE)
    const readers = [log.reader(), log.reader()]
    const texts = ['', '']
    let written = ''
    for (let step = 0; step < 3_000; step++) {
      written += `${step},`
      log.add(output(`${step},`))
      if (step % 7 === 0) log.add({ _tag: 'Cleared' })
      readers.forEach((reader, index) => {
        if (step % (index * 100 + 1) !== 0 && step < 2_999) return
        for (const event of readAll(reader)) if (event._tag === 'Output') texts[index] += event.data
      })
    }
    assert.deepStrictEqual(texts, [written, written])
  })
})

describe('processes of a terminal', () => {
  it('finds jobs, and children that left the terminal, but nothing else', () => {
    const all = parseProcesses(`
      1     0     1 ??
     50     1    50 ??
    200   100   200 ttys001
    100    50   100 ttys001
    300   200   200 ttys001
    400   300   400 ??
    500     1   500 ttys001
    600    50   600 ttys002
    `)
    assert.sameMembers([...groupsOf(100, all)], [100, 200, 400, 500])
    assert.deepStrictEqual(groupsOf(999, all), [])
  })
})

const inFolder = (files: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'terminal-')))
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), text, { mode: 0o755 })
      }
      return dir
    }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )

describe('project commands', () => {
  it('reads Makefiles and justfiles', () => {
    assert.deepStrictEqual(
      makeTargets(
        '.PHONY: build\nCC := gcc\nX ::= 1\nexport A = b:c\nbuild test: src/a.c\n\tcc a:b\nall:: build\n%.o: %.c\nout/app: x\nbuild:\n',
      ),
      ['build', 'test', 'all'],
    )
    assert.deepStrictEqual(
      justRecipes(
        'set shell := ["sh"]\nalias b := build\nx := "1"\n\n# Builds\nbuild target="all": lint\n  echo a:\n@lint:\n_hidden:\n[private]\nsecret:\n[group("x")]\ndeploy env:\n',
      ),
      ['build', 'lint', 'deploy'],
    )
  })

  it.effect('uses the package manager of the nearest lockfile', () =>
    Effect.gen(function* () {
      const root = yield* inFolder({
        'pnpm-lock.yaml': '',
        'package.json': '{}',
        'tools/old/yarn.lock': '',
        'tools/old/package.json': '{}',
      })
      const of = (folder: string) => commandLine(root, { kind: 'script', name: 'test', folder })
      assert.deepStrictEqual(yield* of(''), { file: 'pnpm', args: ['run', 'test'], cwd: join(root, '') })
      assert.strictEqual((yield* of('apps/web')).file, 'pnpm')
      assert.deepStrictEqual(yield* of('tools/old'), {
        file: 'yarn',
        args: ['run', 'test'],
        cwd: join(root, 'tools/old'),
      })
      const web = commandLine(join(root, 'apps/web'), { kind: 'script', name: 'test', folder: '' })
      assert.strictEqual((yield* web).file, 'npm')
      mkdirSync(join(root, '.git'))
      assert.deepStrictEqual(yield* web, { file: 'pnpm', args: ['run', 'test'], cwd: join(root, 'apps/web') })
      const bare = yield* inFolder({ 'package.json': '{"packageManager":"bun@1.3.0"}' })
      assert.strictEqual((yield* commandLine(bare, { kind: 'script', name: 'x', folder: '' })).file, 'bun')
      const inner = yield* inFolder({
        '.git/HEAD': '',
        'package.json': '{}',
        'web/package.json': '{"packageManager":"yarn@4.9.0"}',
      })
      const ofInner = commandLine(join(inner, 'web'), { kind: 'script', name: 'x', folder: '' })
      assert.strictEqual((yield* ofInner).file, 'yarn')
    }).pipe(Effect.scoped),
  )
})

describe('environment', () => {
  it('is the user’s own, without ours', () => {
    const { LANG, TERM, ...env } = terminalEnv({
      PATH: '/bin',
      MY_KEY: 'x',
      ELECTRON_RUN_AS_NODE: '1',
      HEARTHSIDE_DRIVER: 'fake',
      npm_config_cache: 'y',
      NODE_ENV: 'development',
      TERM: 'dumb',
      TERM_SESSION_ID: '1',
    })
    assert.strictEqual(TERM, 'xterm-256color')
    assert.strictEqual(LANG, 'en_US.UTF-8')
    assert.deepStrictEqual(env, { PATH: '/bin', MY_KEY: 'x', COLORTERM: 'truecolor', TERM_PROGRAM: 'Hearthside' })
  })

  it('has all that a folder chooses, but the terminal is ours', () => {
    const login = { NODE_ENV: 'development', npm_config_registry: 'a', KEY: 'x' }
    const env = terminalEnv(login, { NODE_ENV: 'test', npm_config_registry: 'b', TERM: 'dumb', KEY: undefined })
    assert.include(env, { NODE_ENV: 'test', npm_config_registry: 'b', TERM: 'xterm-256color' })
    assert.notProperty(env, 'KEY')
  })
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = <A>(what: () => A | undefined | false | null) =>
  Effect.suspend(() => {
    const found = what()
    return found ? Effect.succeed(found) : Effect.fail('not yet')
  }).pipe(Effect.retry(Schedule.spaced('20 millis')), Effect.timeout('30 seconds'))

it.live('waits until a program that ignores the polite signal is gone', () =>
  Effect.gen(function* () {
    const program = spawn('/bin/sh', ['-c', 'trap "" HUP; echo; while :; do sleep 0.1; done'], { detached: true })
    yield* Effect.promise(() => once(program.stdout, 'data'))
    const pid = program.pid ?? 0
    yield* endTerminal(pid)
    // Its group: the program itself is listed until we, its parent, have noticed.
    assert.isFalse(signalGroup(pid, 0))
  }).pipe(
    Effect.provide(Exec.layer),
    Effect.provide(Layer.succeed(LoginEnv, Effect.succeed({ PATH: '/usr/bin:/bin' }))),
  ),
)

const projectId = ProjectId.make('shop')
const PLACE: Place = { projectId, threadId: ThreadId.make('chat') }

/** The terminals of a project with one chat. `screen` is everything a subscriber got. */
const setup = Effect.fnUntraced(function* (
  files: Readonly<Record<string, string>> = {},
  {
    SHELL = '/bin/sh',
    folderEnv = () => ({}),
    port = null,
  }: {
    readonly SHELL?: string
    readonly folderEnv?: (folder: string) => EnvChange | Effect.Effect<EnvChange>
    readonly port?: number | null
  } = {},
) {
  const root = yield* inFolder({ 'src/app.ts': '', ...files })
  /** The chat's, which can move. */
  const folder = { now: root }
  const workspace = yield* SubscriptionRef.make({
    projects: [{ id: projectId, name: 'shop', path: root }],
    threads: [{ id: PLACE.threadId, projectId }],
  } as unknown as Workspace)
  /** What the agent heard of how commands ended. */
  const told: Array<{ readonly id: ThreadId; readonly message: Message; readonly haltsBefore: number }> = []
  const back: Array<ThreadId> = []
  const preparing = { now: false }
  const threads = {
    workspace: SubscriptionRef.changes(workspace),
    folderOf: () => Effect.sync(() => folder.now),
    isPreparing: () => Effect.sync(() => preparing.now),
    findThread: (wanted: ThreadId) =>
      Effect.suspend(() => {
        const thread = SubscriptionRef.getUnsafe(workspace).threads.find(({ id }) => id === wanted)
        return thread ? Effect.succeed(thread) : Effect.fail('gone')
      }),
    workIn: <A, E>(_: string, work: Effect.Effect<A, E>) => work,
    haltsOf: () => Effect.succeed(3),
    noteBack: (id: ThreadId) => Effect.sync(() => back.push(id)),
    tellRan: (id: ThreadId, message: Message, haltsBefore: number) =>
      Effect.sync(() => told.push({ id, message, haltsBefore })),
  }
  const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
  const env = { PATH: `${root}/bin:/usr/bin:/bin`, HOME: root, SHELL, PS1: '$ ' }
  const api = yield* terminalHandlers.pipe(
    Scope.provide(scope),
    Effect.provide(Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(env))))),
    Effect.provideService(FolderEnv, (folder) => {
      const change = folderEnv(folder)
      return Effect.isEffect(change) ? change : Effect.succeed(change)
    }),
    Effect.provideService(Threads, threads as unknown as Threads['Service']),
    Effect.provide(
      Layer.mock(Ports, {
        portOf: () => Effect.succeed(port),
        envOf: () => Effect.succeed(port === null ? {} : { PORT: `${port}` }),
      }),
    ),
  )
  let list: ReadonlyArray<Terminal> = []
  yield* Effect.forkScoped(
    Stream.runForEach(api.WatchTerminals(), (all) =>
      Effect.sync(() => {
        list = all
      }),
    ),
  )
  const open = (command: Command | null = null) => api.OpenTerminal({ place: PLACE, command, ...SIZE })
  const watch = Effect.fnUntraced(function* (terminalId: TerminalId) {
    const seen = { text: '', events: [] as Array<TerminalEvent> }
    const fiber = yield* Effect.forkScoped(
      Stream.runForEach(api.WatchTerminal({ terminalId }), (event) =>
        Effect.sync(() => {
          seen.events.push(event)
          if (event._tag === 'Output') seen.text += event.data
        }),
      ),
    )
    return { seen, fiber }
  })
  const type = (terminalId: TerminalId, data: string) => api.WriteTerminal({ terminalId, data })
  return { api, back, root, folder, preparing, scope, workspace, open, watch, type, told, list: () => list }
})
const live = (name: string, test: () => Effect.Effect<void, unknown, Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 20_000)

const realThreads = (root: string) =>
  Threads.layer.pipe(
    Layer.provide(pretending(root)),
    Layer.provideMerge(Exec.layer),
    Layer.provideMerge(
      Layer.succeed(LoginEnv, Effect.succeed({ PATH: '/usr/bin:/bin', HOME: root, SHELL: '/bin/sh' })),
    ),
    Layer.provideMerge(Store.layer(join(root, 'data.db'))),
  )

const lineOf = (line: string) => ({ kind: 'line', line }) as const

describe('a command from the message box', () => {
  live('runs with the user’s aliases, and tells the agent how it ended', () =>
    Effect.gen(function* () {
      const { api, back, list, open, told } = yield* setup(
        { '.zshrc': "alias greet='echo hello'\n" },
        { SHELL: '/bin/zsh' },
      )
      yield* open(lineOf('greet $((40 + 2)); false'))
      const [first] = yield* until(() => told.length === 1 && told)
      assert.deepStrictEqual(first?.message.ran, { command: 'greet $((40 + 2)); false', code: 1 })
      assert.strictEqual(first?.haltsBefore, 3)
      assert.deepStrictEqual(back, [PLACE.threadId])
      assert.include(first?.message.text, 'It failed with code 1.')
      assert.include(first?.message.text, '\n```\nhello 42\n```')
      yield* until(() => list().length === 0)
      const nowhere = { place: { projectId, threadId: null }, command: lineOf('ls'), ...SIZE }
      assert.isTrue(Exit.isFailure(yield* Effect.exit(api.OpenTerminal(nowhere))))
    }),
  )

  live('doesn’t run in the project’s folder while the chat’s worktree is being made', () =>
    Effect.gen(function* () {
      const { list, open, preparing } = yield* setup()
      preparing.now = true
      const refused = yield* Effect.flip(open(lineOf('ls')))
      assert.strictEqual(refused.message, 'This chat’s worktree is still being made.')
      assert.deepStrictEqual(list(), [])
    }),
  )

  live('ends by itself where a pager would wait', () =>
    Effect.gen(function* () {
      const { open, root, told } = yield* setup()
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd: root })
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', Array.from({ length: 100 }, (_, line) => `line ${line}`).join('\n'))
      yield* open(lineOf('git log'))
      const [first] = yield* until(() => told.length === 1 && told)
      assert.deepStrictEqual(first?.message.ran, { command: 'git log', code: 0 })
      assert.include(first?.message.text, 'line 99')
    }),
  )

  live('says once it goes on after its first output, as it may wait for the user', () =>
    Effect.gen(function* () {
      const { list, open, told, type } = yield* setup()
      const id = yield* open(lineOf('printf "Secret: "; read -rs it; echo; echo "$it" | wc -c'))
      yield* until(() => {
        const state = list()[0]?.state
        return state?._tag === 'Running' && state.lasts
      })
      yield* type(id, 'hunter2\r')
      const [first] = yield* until(() => told.length === 1 && told)
      assert.include(first?.message.text, '8\n')
      assert.notInclude(first?.message.text, 'hunter2')
    }),
  )

  live('tells nothing after ⌃C, Stop, or when all terminals end, unless a key came after ⌃C', () =>
    Effect.gen(function* () {
      const { api, list, open, scope, told, type, watch } = yield* setup()
      // It ends well after ⌃C, as many servers do. A program of its own: the shell gives each `sleep` its own ⌃C.
      const server = lineOf(`/bin/sh -c "trap 'echo bye; exit 0' INT; echo ready; while :; do sleep 0.1; done"`)
      const start = Effect.fnUntraced(function* (command: Command) {
        const id = yield* open(command)
        const { seen } = yield* watch(id)
        yield* until(() => seen.text.includes('ready'))
        return id
      })
      yield* type(yield* start(server), '\x03')
      yield* until(() => list().length === 0)
      yield* api.CloseTerminal({ terminalId: yield* start(server), ask: false })
      assert.deepStrictEqual(told, [])

      const asking = yield* start(
        lineOf(`trap 'echo really?' INT; echo ready; until read -r it; do :; done; echo "$it"`),
      )
      yield* type(asking, '\x03')
      yield* type(asking, 'no\r')
      yield* until(() => told.length === 1)

      yield* start(server)
      yield* Scope.close(scope, Exit.void)
      yield* Effect.sleep('300 millis')
      assert.strictEqual(told.length, 1)
    }),
  )
})

describe('terminals', () => {
  live('leave nothing behind when they end', () =>
    Effect.gen(function* () {
      const { api, open } = yield* setup()
      // The Mac has 511 of these for all apps together.
      const count = () =>
        execFileSync('lsof', ['-p', `${process.pid}`], { encoding: 'utf8' }).match(/\/dev\/ptmx/g)?.length ?? 0
      const before = count()
      for (let i = 0; i < 5; i++) {
        const terminalId = yield* open()
        yield* api.CloseTerminal({ terminalId, ask: false })
      }
      yield* until(() => count() === before)
    }),
  )

  live('run the shell in the folder, named after what runs in it, and replay for a new page', () =>
    Effect.gen(function* () {
      const { api, list, open, root, type, watch } = yield* setup()
      const id = yield* open()
      const { seen } = yield* watch(id)
      yield* type(id, 'pwd; stty size; [ -t 0 ] && echo "$TERM $COLORTERM"\r')
      yield* until(() => seen.text.includes('xterm-256color truecolor'))
      assert.include(seen.text, `${root}\r\n24 80\r\n`)
      yield* api.ResizeTerminal({ terminalId: id, cols: 100, rows: 30 })
      yield* type(id, 'stty size\r')
      yield* until(() => seen.text.includes('30 100'))

      yield* type(id, 'cd src\r')
      yield* until(() => list()[0]?.name === 'src')
      yield* type(id, 'sleep 60\r')
      yield* until(() => list()[0]?.name === 'sleep')
      assert.strictEqual(yield* api.CloseTerminal({ terminalId: id, ask: true }), 'sleep')

      const again = yield* watch(id)
      yield* until(() => again.seen.events.at(-1)?._tag === 'Live')
      assert.strictEqual(again.seen.text, seen.text)
      yield* type(id, '\x03')
      yield* until(() => list()[0]?.name === 'src')
      // It starts long after the shell's last output, and says nothing.
      yield* type(id, 'read -t 1; sleep 61\r')
      yield* until(() => list()[0]?.name === 'sleep')
      yield* type(id, '\x03')
      yield* until(() => list()[0]?.name === 'src')
      assert.isNull(yield* api.CloseTerminal({ terminalId: id, ask: true }))
      yield* Fiber.join(again.fiber)
      yield* until(() => list().length === 0)
    }),
  )

  live('go on where they are when their chat goes to another project', () =>
    Effect.gen(function* () {
      const { list, open, root, type, watch, workspace } = yield* setup()
      const id = yield* open()
      const { seen } = yield* watch(id)
      const till = ProjectId.make('till')
      yield* SubscriptionRef.update(
        workspace,
        (all) => ({ ...all, threads: [{ id: PLACE.threadId, projectId: till }] }) as unknown as Workspace,
      )
      yield* until(() => list()[0]?.place.projectId === till)
      yield* type(id, 'pwd\r')
      yield* until(() => seen.text.includes(`${root}\r\n`))
    }),
  )

  const PIDS = ['shell', 'job', 'stubborn', 'detached'] as const
  /** A job in the background, one that ignores hangups, and one in a session of its own. */
  const START = [
    'echo $$ > shell.pid; set -m',
    'sleep 311 & echo $! > job.pid',
    `(trap '' HUP TERM; exec sleep 311) & echo $! > stubborn.pid`,
    `${process.execPath} -e '
const child = require("child_process").spawn("sleep", ["311"], { detached: true, stdio: "ignore" })
require("fs").writeFileSync("detached.pid", String(child.pid)); setInterval(() => {}, 1000)'`,
  ].join('\n')
  const withJobs = Effect.gen(function* () {
    const it = yield* setup({ 'jobs.sh': START })
    const id = yield* it.open()
    yield* it.type(id, '. ./jobs.sh\r')
    const read = (name: string) => {
      const file = join(it.root, `${name}.pid`)
      return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
    }
    const pids = yield* until(() => PIDS.every(read) && PIDS.map(read))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL')
      }),
    )
    assert.deepStrictEqual(pids.map(alive), [true, true, true, true])
    return { ...it, id, pids }
  })

  live('ask before a script is stopped that runs in the same shell, and follow a slow cd', () =>
    Effect.gen(function* () {
      const { api, list, open, type, watch } = yield* setup({ 'deploy.sh': '#!/bin/sh\necho started\nread answer\n' })
      const id = yield* open()
      const { seen } = yield* watch(id)
      yield* type(id, 'i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; cd src\r')
      yield* until(() => list()[0]?.name === 'src')
      yield* type(id, '../deploy.sh\r')
      yield* until(() => seen.text.includes('started'))
      assert.match((yield* api.CloseTerminal({ terminalId: id, ask: true })) ?? '', /sh$/)
      yield* type(id, '\r')
      yield* api
        .CloseTerminal({ terminalId: id, ask: true })
        .pipe(
          Effect.repeat({ until: (program) => program === null, schedule: Schedule.spaced('50 millis') }),
          Effect.timeout('30 seconds'),
        )
    }),
  )

  for (const SHELL of ['/bin/sh', '/bin/zsh'])
    live(`ask before a job that is out of sight is stopped, in ${SHELL}`, () =>
      Effect.gen(function* () {
        // What a startup file leaves running is not the user's.
        const startup = 'set -m\ntail -f /dev/null &\n'
        const files = { '.profile': startup, '.zshrc': startup, 'job.sh': 'echo it runs\nsleep 312\necho\n' }
        const { api, list, open, type, watch } = yield* setup(files, { SHELL })
        const atPrompt = Effect.gen(function* () {
          const id = yield* open()
          const { seen } = yield* watch(id)
          yield* until(() => /[$%] /.test(seen.text))
          return { id, seen }
        })
        const afterTyping = Effect.fnUntraced(function* (line: string) {
          const { id, seen } = yield* atPrompt
          yield* type(id, `${line}; echo that was""it\r`)
          yield* until(() => seen.text.includes('that wasit'))
          return yield* api.CloseTerminal({ terminalId: id, ask: true })
        })
        assert.isNull(yield* afterTyping('cd src'))
        assert.isNull(yield* afterTyping('sleep 0 & sleep 0.3'))
        // Looks like a helper of the prompt.
        assert.isNull(yield* afterTyping('(sleep 312; true) & sleep 0.3'))
        assert.strictEqual(yield* afterTyping('sleep 312 & true'), 'sleep')
        const name = basename(SHELL)
        assert.strictEqual(yield* afterTyping(`${SHELL} job.sh & sleep 0.3`), name)

        const { id } = yield* atPrompt
        const nameNow = () => list().find((one) => one.id === id)?.name
        yield* type(id, 'sleep 312\r')
        yield* until(() => nameNow() === 'sleep')
        yield* type(id, '\x1a')
        yield* until(() => nameNow() !== 'sleep')
        assert.strictEqual(yield* api.CloseTerminal({ terminalId: id, ask: true }), 'sleep')

        const script = yield* atPrompt
        yield* type(script.id, `${SHELL} job.sh\r`)
        yield* until(() => script.seen.text.includes('it runs'))
        yield* type(script.id, '\x1a')
        yield* until(() => /stopped|suspended/i.test(script.seen.text))
        assert.strictEqual(yield* api.CloseTerminal({ terminalId: script.id, ask: true }), name)
      }),
    )

  live('leave nothing behind when the app quits', () =>
    Effect.gen(function* () {
      const { pids, scope } = yield* withJobs
      yield* Scope.close(scope, Exit.void)
      yield* until(() => !pids.some(alive))
    }),
  )

  live('don’t hold up a quit while a command is still being prepared', () =>
    Effect.gen(function* () {
      const asked = Latch.makeUnsafe(false)
      const { list, open, scope } = yield* setup(
        { Makefile: 'dev:\n\t@echo hi\n' },
        { folderEnv: () => Effect.andThen(asked.open, Effect.never) },
      )
      yield* Effect.forkScoped(open({ kind: 'make', name: 'dev', folder: '' }))
      yield* asked.await
      yield* Scope.close(scope, Exit.void).pipe(Effect.timeout('2 seconds'))
      assert.deepStrictEqual(list(), [])
    }),
  )

  live('start a command once, also when the window goes while it is being prepared', () =>
    Effect.gen(function* () {
      const [asked, ready] = [Latch.makeUnsafe(false), Latch.makeUnsafe(false)]
      const { list, open } = yield* setup(
        { Makefile: 'dev:\n\t@sleep 313\n' },
        { folderEnv: () => asked.open.pipe(Effect.andThen(ready.await), Effect.as({})) },
      )
      const command = { kind: 'make', name: 'dev', folder: '' } as const
      const first = yield* Effect.forkScoped(open(command))
      yield* asked.await
      first.interruptUnsafe()
      const second = yield* Effect.forkScoped(open(command))
      yield* ready.open
      const id = yield* Fiber.join(second)
      yield* until(() => list().length > 0)
      assert.deepStrictEqual(
        list().map((one) => [one.id, one.state._tag]),
        [[id, 'Running']],
      )
    }),
  )

  live('end with their chat', () =>
    Effect.gen(function* () {
      const { list, pids, workspace } = yield* withJobs
      yield* SubscriptionRef.update(workspace, (now) => ({ ...now, threads: [] }))
      yield* until(() => list().length === 0 && !pids.some(alive))
    }),
  )

  live('end with their worktree, and none starts there meanwhile', () =>
    Effect.gen(function* () {
      const root = yield* inFolder({ 'shop/a.txt': '', 'two/a.txt': '' })
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const api = yield* terminalHandlers
        const { id: projectId } = yield* threads.addProject(join(root, 'shop'))
        const path = join(root, 'two')
        const { id } = yield* threads.createThread(projectId, { worktree: { path, base: null } })
        const open = (threadId: ThreadId | null) =>
          api.OpenTerminal({ place: { projectId, threadId }, command: null, ...SIZE })
        const stays = yield* open(null)
        yield* api.WriteTerminal({
          terminalId: yield* open(id),
          data: `sh -c 'echo $$ > ${root}/job; exec sleep 311'\r`,
        })
        const job = yield* until(() => existsSync(join(root, 'job')) && Number(readFileSync(join(root, 'job'), 'utf8')))
        assert.isTrue(signalGroup(job, 0))
        yield* threads.vacate(
          path,
          Effect.gen(function* () {
            // By its group, as what has ended still answers to its own number until macOS clears it away.
            assert.isFalse(signalGroup(job, 0))
            assert.include((yield* Effect.orDie(Effect.flip(open(id)))).message, 'being removed')
          }),
        )
        const [left] = yield* Stream.runCollect(Stream.take(api.WatchTerminals(), 1))
        assert.deepStrictEqual(
          left?.map((one) => one.id),
          [stays],
        )
      }).pipe(Effect.provide(realThreads(root)))
    }),
  )

  live('stay open in a chat that is only just there', () =>
    Effect.gen(function* () {
      const root = yield* inFolder({ 'shop/a.txt': '' })
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const api = yield* terminalHandlers
        const { id: projectId } = yield* threads.addProject(join(root, 'shop'))
        const opened = yield* Effect.forEach(Array.from({ length: 10 }), () =>
          Effect.flatMap(threads.createThread(projectId), ({ id: threadId }) =>
            api.OpenTerminal({ place: { projectId, threadId }, command: null, ...SIZE }),
          ),
        )
        yield* Effect.sleep('200 millis')
        const [left] = yield* Stream.runCollect(Stream.take(api.WatchTerminals(), 1))
        assert.deepStrictEqual(
          left?.map(({ id }) => id),
          opened,
        )
      }).pipe(Effect.provide(realThreads(root)))
    }),
  )

  live('make a flood wait for the window, and can still be interrupted', () =>
    Effect.gen(function* () {
      const { api, open, type } = yield* setup()
      const id = yield* open()
      let [received, largest, last] = [0, 0, '']
      yield* Effect.forkScoped(
        Stream.runForEach(api.WatchTerminal({ terminalId: id }), (event) => {
          if (event._tag !== 'Output') return Effect.void
          received += event.data.length
          largest = Math.max(largest, event.data.length)
          // The prompt can come on its own, right behind what is looked for.
          last = (last + event.data).slice(-1_000)
          return Effect.sleep('1 millis')
        }),
      )
      yield* type(id, 'yes\r')
      yield* until(() => received > 3_000_000)
      yield* type(id, '\x03')
      yield* type(id, 'echo do""ne\r')
      yield* until(() => last.includes('done'))
      assert.isBelow(largest, 100_000)
    }),
  )

  live('go on without a window, and lose nothing at the end', () =>
    Effect.gen(function* () {
      const { list, open, watch } = yield* setup({
        Makefile: 'big:\n\t@seq 1 400000; echo the end; exit 3\n',
      })
      const id = yield* open({ kind: 'make', name: 'big', folder: '' })
      const ended = () => list().find((one) => one.id === id && one.state._tag === 'Ended')
      const { state } = yield* until(ended)
      assert.deepStrictEqual(state, { _tag: 'Ended', code: 2 })
      const { seen } = yield* watch(id)
      yield* until(() => seen.text.includes('the end'))
      assert.isAbove(seen.text.length, 1_900_000)
      assert.isBelow(seen.text.length, 2_700_000)
      assert.include(seen.text, '\n399999\r\n400000\r\nthe end\r\n')
    }),
  )

  live('run project commands, once at a time and in the same tab', () =>
    Effect.gen(function* () {
      const { api, list, open, root, watch } = yield* setup({
        'package.json': '{"scripts":{"dev":"x","-x":"y"}}',
        'apps/web/package.json': '{"scripts":{"test":"x"}}',
        'apps/web/yarn.lock': '',
        'node_modules/a/package.json': '{"scripts":{"no":"x"}}',
        '.gitignore': 'node_modules\n',
        'bin/yarn': '#!/bin/sh\necho "yarn $* in $PWD"; echo ran >> "$HOME/log"; [ -e "$HOME/go" ]',
        Makefile: 'build:\n\tsleep 60\n',
      })
      execFileSync('git', ['init', '-q'], { cwd: root })
      const [dev, build] = yield* api.ListCommands({ place: PLACE, where: 'root' })
      assert.deepStrictEqual(
        [dev, build],
        [
          { kind: 'script', name: 'dev', folder: '' },
          { kind: 'make', name: 'build', folder: '' },
        ],
      )
      const test = { kind: 'script', name: 'test', folder: 'apps/web' } as const
      assert.deepStrictEqual(yield* api.ListCommands({ place: PLACE, where: 'packages' }), [test])

      const id = yield* open(test)
      assert.strictEqual(list()[0]?.name, 'web test')
      yield* until(() => list()[0]?.state._tag === 'Ended')
      assert.deepStrictEqual(list()[0]?.state, { _tag: 'Ended', code: 1 })
      const { seen } = yield* watch(id)
      yield* until(() => seen.text.includes(`yarn run test in ${root}/apps/web`))
      writeFileSync(join(root, 'go'), '')
      const second = yield* open(test)
      assert.notStrictEqual(second, id)
      yield* until(() => list().length === 1 && list()[0]?.state._tag === 'Ended' && list()[0])
      assert.deepStrictEqual(list()[0]?.state, { _tag: 'Ended', code: 0 })

      const running = yield* open(build)
      assert.strictEqual(yield* open(build), running)
      assert.strictEqual(yield* api.CloseTerminal({ terminalId: running, ask: true }), 'build')
      for (const command of [
        { ...test, name: 'other' },
        { ...test, folder: '../..' },
      ])
        assert.include((yield* Effect.flip(open(command))).message, 'no longer in this project')
      assert.strictEqual((yield* Effect.flip(open(dev))).message, 'npm is not installed.')
    }),
  )

  live('start a command again once the chat has another folder, beside the one that runs in the old', () =>
    Effect.gen(function* () {
      const Makefile = 'dev:\n\tsleep 60\n'
      const { folder, list, open, root } = yield* setup({ Makefile, 'two/Makefile': Makefile })
      const dev = { kind: 'make', name: 'dev', folder: '' } as const
      const first = yield* open(dev)
      folder.now = join(root, 'two')
      const second = yield* open(dev)
      assert.strictEqual(yield* open(dev), second)
      yield* until(() => list().length === 2)
      assert.deepStrictEqual(
        list().map(({ id, root, state }) => [id, root, state._tag]),
        [
          [first, root, 'Running'],
          [second, join(root, 'two'), 'Running'],
        ],
      )
    }),
  )

  live('say so when tests end well without one that passed', () =>
    Effect.gen(function* () {
      const { api, list } = yield* setup({
        'package.json': '{"devDependencies":{"vitest":"5"}}',
        'a.test.ts': '',
        'node_modules/.bin/vitest': '#!/bin/sh\necho " Tests  1 skipped (1)"\n',
      })
      const run = api.OpenTerminal({
        place: PLACE,
        command: { kind: 'test', path: 'a.test.ts', tests: { _tag: 'All', names: [] } },
        ...SIZE,
      })
      yield* run
      const { state } = yield* until(() => list().find((one) => one.state._tag !== 'Running'))
      assert.deepStrictEqual(state, { _tag: 'NoPass' })
    }),
  )

  live('run a Go test with its own build tags and those of the user', () =>
    Effect.gen(function* () {
      const { api, list, root, watch } = yield* setup({
        'go.mod': '',
        'a_test.go': '//go:build integration\n\npackage a\n',
        'bin/go': '#!/bin/sh\n[ "$*" = "env GOFLAGS" ] && exec cat flags\necho "go $3 $4 in $PWD"\n',
      })
      for (const [flags, tags] of [
        ['', 'integration'],
        ['-mod=mod', 'integration'],
        ['-tags=integration,sqlite -v', 'integration,sqlite'],
        ['-tags=old --tags=sqlite', 'integration,sqlite'],
        ["-v '-tags=sqlite json'", 'integration,sqlite,json'],
      ] as const) {
        writeFileSync(join(root, 'flags'), `${flags}\n`)
        const id = yield* api.OpenTerminal({
          place: PLACE,
          command: { kind: 'test', path: 'a_test.go', tests: { _tag: 'All', names: [['TestA']] } },
          ...SIZE,
        })
        yield* until(() => list().find((one) => one.id === id && one.state._tag !== 'Running'))
        const { seen } = yield* watch(id)
        yield* until(() => seen.text.includes(` in ${root}`))
        assert.include(seen.text, `go -tags=${tags} -run=`, flags)
      }
    }),
  )

  live('start tests that still run again, once the old ones are gone', () =>
    Effect.gen(function* () {
      const { api, list, open, root } = yield* setup({
        'package.json': '{"devDependencies":{"vitest":"5"}}',
        'a.test.ts': '',
        // Says so when another one is still there.
        'node_modules/.bin/vitest':
          '#!/bin/sh\ntrap "" HUP\nkill -0 $(cat pid) 2>/dev/null && echo both >> log\necho $$ > pid\nwhile :; do sleep 0.1; done\n',
      })
      const run = (path: string) =>
        api.OpenTerminal({ place: PLACE, command: { kind: 'test', path, tests: { _tag: 'All', names: [] } }, ...SIZE })
      const pid = () => existsSync(join(root, 'pid')) && Number(readFileSync(join(root, 'pid'), 'utf8'))
      const first = yield* run('a.test.ts')
      const shell = yield* open()
      const before = yield* until(pid)
      const second = yield* run('a.test.ts')
      assert.notStrictEqual(second, first)
      yield* until(() => pid() !== before && pid())
      assert.isFalse(existsSync(join(root, 'log')))
      yield* until(() => list()[0]?.id === second)
      assert.deepStrictEqual(
        list().map(({ id }) => id),
        [second, shell],
      )
      rmSync(join(root, 'a.test.ts'))
      assert.include((yield* Effect.flip(run('a.test.ts'))).message, 'not there any more')
      assert.deepStrictEqual(list()[0]?.state, { _tag: 'Running' })
    }),
  )

  live('find the files that output means, but none outside', () =>
    Effect.gen(function* () {
      const { api, open, root, type } = yield* setup({ 'apps/web/src/page.tsx': '' })
      symlinkSync('/etc', join(root, 'etc'))
      const id = yield* open()
      yield* type(id, 'cd apps/web\r')
      const paths = [
        'src/page.tsx',
        'src/app.ts',
        'b/src/app.ts',
        join(root, 'src/app.ts'),
        'src',
        '/etc/hosts',
        'etc/hosts',
      ]
      const found = yield* api
        .LocateFiles({ terminalId: id, paths })
        .pipe(
          Effect.repeat({ until: ([first]) => first !== null, schedule: Schedule.spaced('50 millis') }),
          Effect.timeout('30 seconds'),
        )
      const app = 'src/app.ts'
      assert.deepStrictEqual(found, ['apps/web/src/page.tsx', app, app, app, null, null, null])
    }),
  )

  live('find the one file in a deeper folder that output means', () =>
    Effect.gen(function* () {
      const { api, open } = yield* setup({
        'go/shop/cart_test.go': '',
        'go/shop/user_test.go': '',
        'go/user_test.go': '',
        'apps/web/src/page.tsx': '',
      })
      const terminalId = yield* open()
      const paths = [
        'cart_test.go',
        './src/page.tsx',
        'user_test.go',
        'art_test.go',
        '../cart_test.go',
        '/cart_test.go',
      ]
      assert.deepStrictEqual(yield* api.LocateFiles({ terminalId, paths }), [
        'go/shop/cart_test.go',
        'apps/web/src/page.tsx',
        null,
        null,
        null,
        null,
      ])
    }),
  )

  live('close when the user leaves the shell, but not when it could not start', () =>
    Effect.gen(function* () {
      const { list, open, type, watch } = yield* setup()
      const id = yield* open()
      const { seen } = yield* watch(id)
      yield* until(() => seen.text.includes('$ '))
      yield* type(id, 'exit 4\r')
      yield* until(() => list().length === 0)
      const broken = yield* setup({ '.profile': 'echo broken; exit 5\n' })
      yield* broken.open()
      const { state } = yield* until(() => broken.list().find((one) => one.state._tag === 'Ended'))
      assert.deepStrictEqual(state, { _tag: 'Ended', code: 5 })
    }),
  )

  live('end with the process that shows them, however it ends', () =>
    Effect.gen(function* () {
      const root = yield* inFolder({})
      const owner = spawn(
        process.execPath,
        [
          '-e',
          `const shell = require('node-pty').spawn('/bin/zsh', ['-fi'], { cwd: ${JSON.stringify(root)} })
          // From its prompt on it reads what is typed.
          // Not a job in the background: zsh sometimes forgets those when its terminal is gone.
          let typed = false
          shell.onData(() => { if (!typed) shell.write('sh -c "echo \\\\$\\\\$ > job; exec sleep 311"\\r'); typed = true })
          require('fs').writeFileSync(${JSON.stringify(join(root, 'shell'))}, String(shell.pid))`,
        ],
        { stdio: 'ignore' },
      )
      const read = (name: string) => (existsSync(join(root, name)) ? Number(readFileSync(join(root, name), 'utf8')) : 0)
      const pids = yield* until(() => (read('shell') && read('job') ? [read('shell'), read('job')] : null))
      assert.notStrictEqual(pids[0], pids[1])
      owner.kill('SIGKILL')
      yield* until(() => !pids.some(alive))
    }),
  )
})

describe('the environment of a folder', () => {
  live('is that of its commands, but the port of the worktree counts', () =>
    Effect.gen(function* () {
      const files = {
        'package.json': '{}',
        'web/package.json': '{"scripts":{"dev":"x"}}',
        'web/tools/npm': '#!/bin/sh\necho "[$NODE $PORT $NODE_ENV $(printenv HOME || echo gone)]"\n',
      }
      const { open, root, watch } = yield* setup(files, {
        port: 41_230,
        folderEnv: (folder) => ({
          ...{ PATH: `${folder}/tools:/usr/bin:/bin`, NODE: '20', PORT: '3000', NODE_ENV: 'test', HOME: undefined },
        }),
      })
      execFileSync('git', ['init', '-q'], { cwd: root })
      const { seen } = yield* watch(yield* open({ kind: 'script', name: 'dev', folder: 'web' }))
      yield* until(() => seen.text.includes('[20 41230 test gone]'))
    }),
  )

  live('is the project’s for a test that starts further up', () =>
    Effect.gen(function* () {
      const pytest = '#!/bin/sh\necho "[$(pwd) $CHOSEN]"\n'
      const { folder, open, root, watch } = yield* setup(
        { 'pytest.ini': '[pytest]', 'api/test_a.py': '', 'api/.venv/bin/pytest': pytest },
        { folderEnv: (chosen) => ({ CHOSEN: chosen }) },
      )
      execFileSync('git', ['init', '-q'], { cwd: root })
      folder.now = join(root, 'api')
      const { seen } = yield* watch(yield* open({ kind: 'test', path: 'test_a.py', tests: { _tag: 'All', names: [] } }))
      yield* until(() => /\[.*\]/s.test(seen.text))
      assert.include(seen.text.replaceAll(/[\r\n]/g, ''), `[${root} ${root}/api]`)
    }),
  )

  live('is left out while a stranger’s branch is checked out', () =>
    Effect.gen(function* () {
      const files = { 'package.json': '{"scripts":{"dev":"x"}}', 'bin/npm': '#!/bin/sh\necho "[$NODE]"\n' }
      const { open, root, watch } = yield* setup(files, { folderEnv: () => ({ NODE: 'theirs' }) })
      execFileSync('git', ['init', '-qb', 'patch'], { cwd: root })
      execFileSync('git', ['config', 'branch.patch.merge', 'refs/pull/7/head'], { cwd: root })
      const { seen } = yield* watch(yield* open({ kind: 'script', name: 'dev', folder: '' }))
      yield* until(() => /\[.*\]/.test(seen.text))
      assert.include(seen.text, '[]')
    }),
  )
})

describe('ports of a worktree', () => {
  live('are known to its programs', () =>
    Effect.gen(function* () {
      const { open, type, watch } = yield* setup({}, { port: 41_230 })
      const id = yield* open()
      const { seen } = yield* watch(id)
      yield* type(id, 'echo "[$PORT]"\r')
      yield* until(() => seen.text.includes(`[41230]`))
    }),
  )
})

describe('text of a terminal', () => {
  const found = (text: string) =>
    pathsIn(text).map(({ at, length, line, path }) => [path, line, text.slice(at, at + length)])

  it('finds paths and their lines, but no web addresses', () => {
    assert.deepStrictEqual(found(' ❯ test/a.test.ts:31:14, src/[id]/page.tsx.'), [
      ['test/a.test.ts', 31, 'test/a.test.ts:31:14'],
      ['src/[id]/page.tsx', undefined, 'src/[id]/page.tsx'],
    ])
    assert.deepStrictEqual(found('src/app.ts(12,5): error TS1 in ./b.ts'), [
      ['src/app.ts', 12, 'src/app.ts(12,5)'],
      ['./b.ts', undefined, './b.ts'],
    ])
    assert.deepStrictEqual(found('at x (file:///tmp/a.ts:3:1) README.md:7 ~/x/y'), [
      ['/tmp/a.ts', 3, 'file:///tmp/a.ts:3:1'],
      ['README.md', 7, 'README.md:7'],
      ['~/x/y', undefined, '~/x/y'],
    ])
    assert.deepStrictEqual(
      found('app/(shop)/page.tsx:12:5 (app/(shop)/(new)/a.ts) f ((shop)/b.ts:3:1) g(src/c.ts:4)'),
      [
        ['app/(shop)/page.tsx', 12, 'app/(shop)/page.tsx:12:5'],
        ['app/(shop)/(new)/a.ts', undefined, 'app/(shop)/(new)/a.ts'],
        ['(shop)/b.ts', 3, '(shop)/b.ts:3:1'],
        ['src/c.ts', 4, 'src/c.ts:4'],
      ],
    )
    assert.deepStrictEqual(found('  File "my shop/a.py", line 12, in x; File "b.py"'), [
      ['my shop/a.py', 12, 'File "my shop/a.py", line 12'],
    ])
    assert.deepStrictEqual(found('see https://example.com/a/b.ts:3 and plain words'), [])
  })

  it('finds the line however ShellCheck, Terraform and PHP name it', () => {
    for (const [text, path, line, all] of [
      ['In a.sh line 3:', 'a.sh', 3, 'a.sh line 3'],
      ['In scripts/a.sh line 3:', 'scripts/a.sh', 3, 'scripts/a.sh line 3'],
      ['  on main.tf line 4, in resource "x" "y":', 'main.tf', 4, 'main.tf line 4'],
      ['PHP Fatal error:  no in /x/app/A.php on line 12', '/x/app/A.php', 12, '/x/app/A.php on line 12'],
      ['#0 /x/app/A.php(12): foo()', '/x/app/A.php', 12, '/x/app/A.php(12)'],
    ] as const)
      assert.deepStrictEqual(found(text), [[path, line, all]])
    assert.deepStrictEqual(found('yaml: line 12: did not find expected key'), [])
  })

  it('finds words in rows, also where a line was wrapped', () => {
    const rows = [
      { text: 'Error: one', continues: false },
      { text: 'an err', continues: false },
      { text: 'or and err', continues: true },
      { text: 'or', continues: true },
      { text: 'or', continues: false },
    ]
    assert.deepStrictEqual(placesIn(rows, 'error'), [
      { start: { row: 0, at: 0 }, end: { row: 0, at: 5 } },
      { start: { row: 1, at: 3 }, end: { row: 2, at: 2 } },
      { start: { row: 2, at: 7 }, end: { row: 3, at: 2 } },
    ])
    assert.lengthOf(placesIn(rows, '.'), 0)
    assert.lengthOf(placesIn(rows, ' '), 0)
  })

  it('puts text in a code block that it can’t end', () => {
    assert.strictEqual(inCodeBlock('  a\nb  \n\n'), '```\n  a\nb\n```\n')
    assert.strictEqual(inCodeBlock('```x```'), '````\n```x```\n````\n')
  })
})
