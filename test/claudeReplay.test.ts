import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk/core'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { openSession } from '../src/backend/claude/ClaudeDriver.ts'
import { queryOptions } from '../src/backend/claude/config.ts'
import type { Launcher } from '../src/backend/claude/process.ts'
import type { ProviderEvent, Session } from '../src/backend/Driver.ts'
import type { SharedContext } from '../src/backend/SharedContext.ts'
import { claudeScenario, runTurn } from './scenario.ts'

const FIXTURES = join(import.meta.dirname, 'fixtures')
const CONTEXT: SharedContext = {
  instructions: 'Shared instructions',
  skillsDir: '/fixture/skills',
  memoryDir: '/fixture/memory',
  memoryIndex: '',
  mcpServers: {},
}
const OPTIONS = {
  ...queryOptions({ cwd: '/', context: CONTEXT, bridge: '/fixture/bridge', mcpServers: {} }),
  pathToClaudeCodeExecutable: '/claude',
}

type Json = Record<string, unknown>
type Request = Json & { readonly subtype: string }
type Line = Json & { readonly type: string; readonly request_id?: string; readonly request?: Request }

/** A Claude process whose side of the conversation the test plays. */
const fakeClaude = (onLine: (line: Line, say: (...lines: ReadonlyArray<object>) => void) => void) => {
  const stdout = new PassThrough()
  const say = (...lines: ReadonlyArray<object>) => {
    for (const line of lines) stdout.write(`${JSON.stringify(line)}\n`)
  }
  let rest = ''
  const stdin = new Writable({
    write: (chunk, _encoding, done) => {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines) onLine(JSON.parse(line), say)
      done()
    },
  })
  let exitCode: number | null = null
  const exit = (code: number) => {
    if (exitCode !== null) return
    exitCode = code
    stdout.end()
    process.emit('exit', code, null)
  }
  const process = Object.assign(new EventEmitter(), { stdin, stdout, killed: false, kill: () => (exit(143), true) })
  Object.defineProperty(process, 'exitCode', { get: () => exitCode })
  let lastError = ''
  return {
    say,
    crash: (error: string) => {
      lastError = error
      exit(1)
    },
    launcher: {
      spawn: () => process as unknown as SpawnedProcess,
      track: Effect.void,
      kill: Effect.sync(() => exit(143)),
      lastError: () => lastError,
    } satisfies Launcher,
  }
}

/** Plays a recording, checking that the driver and the SDK send the same messages in the same order. */
const replay = (file: string) => {
  const log = readFileSync(join(FIXTURES, file), 'utf8').trimEnd().split('\n')
  const parse = (line = '> {}'): Line => JSON.parse(line.slice(2))
  /** The SDK makes up new request ids each time. */
  const ids = new Map<string, string>()
  let next = 0
  return fakeClaude((sent, say) => {
    const recorded = parse(log[next++])
    const { request_id: actual, ...message } = sent
    const { request_id: old, ...expected } = recorded
    assert.deepStrictEqual(message, expected)
    if (old && actual) ids.set(old, actual)
    while (log[next]?.startsWith('< ')) {
      const answer = parse(log[next++]) as Line & { response?: { request_id: string } }
      const id = answer.response && ids.get(answer.response.request_id)
      say(id ? { ...answer, response: { ...answer.response, request_id: id } } : answer)
    }
  })
}

const isApproval = (event: ProviderEvent) => event._tag === 'ApprovalRequested' || event._tag === 'ApprovalResolved'
/** Without requests: these reach us beside the other messages, so they can overtake the item they are about. */
const summary = (events: ReadonlyArray<ProviderEvent>) =>
  events.flatMap((event) => {
    if (isApproval(event)) return []
    switch (event._tag) {
      case 'ItemDelta':
        return []
      case 'ItemUpdated': {
        const { content, status } = event.item
        const text = 'text' in content ? content.text : 'output' in content ? content.output : ''
        return [`${content._tag} ${status} ${text}`.trim()]
      }
      case 'TurnEnded':
        return [`TurnEnded ${event.failure ?? 'ok'}`]
      default:
        return [event._tag]
    }
  })

const said = (text: string) => ['AgentMessage running', `AgentMessage completed ${text}`]

for (const file of readdirSync(FIXTURES).filter((name) => /^claude-.*-turns/.test(name))) {
  describe(file, () => {
    it.live('approve, decline, interrupt, fail, delegate and stop early', () =>
      Effect.gen(function* () {
        const turns = yield* claudeScenario(yield* openSession(OPTIONS, replay(file).launcher, null, []))
        const approvals = Object.values(turns).map((events) => events.filter(isApproval).map(({ _tag }) => _tag))
        const asked = ['ApprovalRequested', 'ApprovalResolved']
        assert.deepStrictEqual(approvals, [[...asked, ...asked, ...asked], asked, [], [], asked, asked, asked, []])
        assert.deepStrictEqual(summary(turns.accepted), [
          'TurnStarted',
          'Command running',
          'Command completed from-command',
          'FileChange running',
          'FileChange completed',
          'FileChange running',
          'FileChange completed',
          ...said('Reply to run and edit'),
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.declined), [
          'TurnStarted',
          'Command running',
          'Command declined',
          ...said('Reply to run only'),
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.interrupted), ['TurnStarted', ...said('thinking forever'), 'TurnEnded ok'])
        assert.deepStrictEqual(summary(turns.failed), ['TurnStarted', 'TurnEnded API Error: 400 The model refused.'])
        for (const stopped of [turns.stoppedWaiting, turns.stoppedRunning])
          assert.deepStrictEqual(summary(stopped), [
            'TurnStarted',
            'Command running',
            'Command interrupted',
            'TurnEnded ok',
          ])
        const delegated = summary(turns.delegated)
        assert.include(delegated, 'Tool completed Reply to subagent work')
        assert.deepStrictEqual(delegated.slice(-3), [...said('Reply to delegate'), 'TurnEnded ok'])
        assert.deepStrictEqual(summary(turns.stoppedEarly), ['TurnStarted', 'TurnEnded ok'])
      }).pipe(Effect.scoped, Effect.timeout('4 seconds')),
    )

    it.live('resume', () =>
      Effect.gen(function* () {
        const claude = replay(file.replace('-turns', '-resume'))
        const session = yield* openSession(OPTIONS, claude.launcher, 'recorded', [])
        const events = yield* runTurn(session, 'more', 'decline')
        assert.deepStrictEqual(summary(events), ['TurnStarted', ...said('Reply to more'), 'TurnEnded ok'])
      }).pipe(Effect.scoped, Effect.timeout('4 seconds')),
    )
  })
}

/** A Claude that is signed in and answers requests, except where `silent`; the test says the rest. */
const scripted = (account: object = { apiProvider: 'firstParty' }, silent = '') => {
  const sent: Array<Line> = []
  const claude = fakeClaude((line, say) => {
    sent.push(line)
    if (line.type !== 'control_request' || line.request?.subtype === silent) return
    const response = line.request?.subtype === 'initialize' ? { account, settings_applied: true } : {}
    say({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response } })
  })
  const interrupts = () => sent.filter((line) => line.request?.subtype === 'interrupt').length
  return { ...claude, sent, interrupts }
}
const system = (subtype: string, rest: object = {}) => ({
  type: 'system',
  subtype,
  session_id: 's',
  uuid: 'u',
  ...rest,
})
const state = (value: string) => system('session_state_changed', { state: value })
const [running, idle] = [state('running'), state('idle')]
const init = system('init', { mcp_servers: [] })

/** Collects a session's events as they come. */
const listen = Effect.fnUntraced(function* (session: Session) {
  const events: Array<ProviderEvent> = []
  yield* session.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => events.push(event))),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  )
  return events
})
/** Lets streams, promises and fibres run until they have to wait. */
const settle = Effect.promise(async () => {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
})

describe('Claude edge cases', () => {
  it.effect('explains a missing sign-in', () =>
    Effect.gen(function* () {
      const { launcher } = scripted({ tokenSource: 'none', apiProvider: 'firstParty' })
      const error = yield* Effect.flip(openSession(OPTIONS, launcher, null, []))
      assert.include(error.message, 'not signed in')
    }),
  )

  it.effect('gives the reason when Claude dies', () =>
    Effect.gen(function* () {
      const { crash, launcher } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const ended = yield* Effect.forkChild(Effect.flip(Stream.runDrain(session.events)))
      crash('out of memory')
      assert.strictEqual((yield* Fiber.join(ended)).message, 'out of memory')
    }),
  )

  it.effect('gives the reason when Claude dies while starting', () =>
    Effect.gen(function* () {
      const { crash, launcher } = scripted({}, 'initialize')
      const opening = yield* Effect.forkChild(Effect.flip(openSession(OPTIONS, launcher, 'gone', [])))
      yield* settle
      crash('No conversation found with session ID: gone')
      assert.match((yield* Fiber.join(opening)).message, /^No conversation found/)
    }),
  )

  it.effect('holds a Stop back until Claude can take it, and stops whatever starts until then', () =>
    Effect.gen(function* () {
      const { interrupts, launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* listen(session)
      yield* session.sendTurn('hi')
      yield* session.interrupt
      assert.strictEqual(interrupts(), 0)
      say(system('status', { status: null }))
      yield* settle
      say(running, init)
      yield* settle
      assert.strictEqual(interrupts(), 1)
      say(init)
      yield* settle
      assert.strictEqual(interrupts(), 2)
      // The next turn must not inherit it.
      say(idle)
      yield* settle
      yield* session.sendTurn('again')
      say(running, init)
      yield* settle
      assert.strictEqual(interrupts(), 2)
    }),
  )

  it.effect('does not keep a Stop that comes just after the turn', () =>
    Effect.gen(function* () {
      const { interrupts, launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* listen(session)
      yield* session.sendTurn('hi')
      say(running, init, idle)
      yield* settle
      yield* session.interrupt
      say(running, init)
      yield* settle
      assert.strictEqual(interrupts(), 0)
    }),
  )

  it.effect('kills a Claude that ignores Stop', () =>
    Effect.gen(function* () {
      const { launcher, say } = scripted(undefined, 'interrupt')
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const ended = yield* Effect.forkChild(Effect.exit(Stream.runDrain(session.events)))
      say(running, init)
      yield* settle
      const stop = yield* Effect.forkChild(session.interrupt)
      yield* settle
      yield* TestClock.adjust('6 seconds')
      yield* Fiber.join(stop)
      assert.strictEqual((yield* Fiber.join(ended))._tag, 'Failure')
    }),
  )

  it.effect('takes a request back when Claude does', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const request = { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 't' }
      say(running)
      yield* settle
      say({ type: 'control_request', request_id: 'r', request })
      yield* settle
      const ask = events.find((event) => event._tag === 'ApprovalRequested')
      assert.strictEqual(ask?.approval.id, 't')
      say({ type: 'control_cancel_request', request_id: 'r' })
      yield* settle
      assert.deepStrictEqual(
        events.map((event) => event._tag),
        ['TurnStarted', 'ApprovalRequested', 'ApprovalResolved'],
      )
      const before = sent.length
      if (ask) yield* session.respond(ask.approval.id, 'accept')
      yield* settle
      assert.strictEqual(sent.length, before)
      assert.lengthOf(events, 3)
    }),
  )
})
