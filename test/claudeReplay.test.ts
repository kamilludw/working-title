import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk/core'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { STEPS_CALL } from '../src/backend/appTools/steps.ts'
import { openSession } from '../src/backend/claude/ClaudeDriver.ts'
import { writeDraft } from '../src/backend/claude/draft.ts'
import { listModels } from '../src/backend/claude/models.ts'
import type { Launcher } from '../src/backend/claude/process.ts'
import { makeConversation } from '../src/backend/claude/translate.ts'
import { readUsage } from '../src/backend/claude/usage.ts'
import type { ProviderEvent, Session } from '../src/backend/Driver.ts'
import { ApprovalId, ItemId, QueuedId, UNSET } from '../src/shared/domain.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { STARTED } from '../src/shared/transcript.ts'
import { progressOf } from '../src/shared/workflow.ts'
import { fakeClaude, type Json, type Line, OPTIONS } from './fakeClaude.ts'
import { claudeScenario, runTurn, STEERED, steerScenario, stopSubagentScenario } from './scenario.ts'
import { soon } from './soon.ts'

const FIXTURES = join(import.meta.dirname, 'fixtures')
/** Plays a recording, checking that the driver and the SDK send the same messages in the same order. */
const replay = (file: string) => {
  const log = readFileSync(join(FIXTURES, file), 'utf8').trimEnd().split('\n')
  const parse = (line = '> {}'): Line => JSON.parse(line.slice(2))
  /** The SDK makes up new request ids each time. */
  const ids = new Map<string, string>()
  let next = 0
  return fakeClaude((sent, say) => {
    // Asked beside the conversation, and not in the recordings: a Claude that doesn't know it.
    if (/^get_(context_usage|task_output)$/.test(sent.request?.subtype ?? '')) {
      say({ type: 'control_response', response: { subtype: 'error', request_id: sent.request_id, error: 'Unknown' } })
      return
    }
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
      case 'ContextUsed':
      case 'TokensUsed':
        return []
      case 'ItemUpdated': {
        const { content, status } = event.item
        const text =
          'text' in content
            ? content.text
            : 'output' in content
              ? content.output
              : 'result' in content
                ? content.result
                : ''
        return [`${content._tag} ${status} ${text}`.trim()]
      }
      case 'Steered':
        return [`Steered ${event.id}`]
      case 'TurnEnded':
        return [`TurnEnded ${event.failure?.reason ?? 'ok'}`]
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
        const contexts = turns.accepted.flatMap((event) => (event._tag === 'ContextUsed' ? [event.context] : []))
        assert.deepStrictEqual(contexts, [{ used: 2, size: 1_000_000 }])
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
        assert.include(delegated, 'Subagent completed Reply to subagent work')
        assert.deepStrictEqual(delegated.slice(-3), [...said('Reply to delegate'), 'TurnEnded ok'])
        assert.deepStrictEqual(summary(turns.stoppedEarly), ['TurnStarted', 'TurnEnded ok'])
      }).pipe(Effect.scoped, soon),
    )

    it.live('resume', () =>
      Effect.gen(function* () {
        const claude = replay(file.replace('-turns', '-resume'))
        const session = yield* openSession(OPTIONS, claude.launcher, 'recorded', [])
        const events = yield* runTurn(session, 'more', 'decline')
        assert.deepStrictEqual(summary(events), ['TurnStarted', 'Moved', ...said('Reply to more'), 'TurnEnded ok'])
      }).pipe(Effect.scoped, soon),
    )
  })
}

for (const file of readdirSync(FIXTURES).filter((name) => /^claude-.*-steer\.jsonl$/.test(name)))
  it.live(`${file}: a message in the middle of a command, which goes on`, () =>
    Effect.gen(function* () {
      const events = yield* steerScenario(yield* openSession(OPTIONS, replay(file).launcher, null, []), 'run long')
      assert.deepStrictEqual(summary(events), [
        'TurnStarted',
        'Command running',
        'BackgroundChanged',
        `Command completed ${STARTED}`,
        `Steered ${STEERED}`,
        ...said('Reply to run long'),
        'TurnEnded ok',
      ])
    }).pipe(Effect.scoped, soon),
  )

for (const file of readdirSync(FIXTURES).filter((name) => /^claude-.*-steer-subagent/.test(name)))
  it.live(`${file}: a message in the middle of a subagent, which goes on and reports`, () =>
    Effect.gen(function* () {
      const session = yield* openSession(OPTIONS, replay(file).launcher, null, [])
      const events = yield* steerScenario(session, 'delegate and wait')
      const subagent = summary(events).filter((line) => line.startsWith('Subagent') && line !== 'Subagent running')
      assert.deepStrictEqual(subagent, ['Subagent completed Reply to subagent wait'])
      assert.include(summary(events), `Steered ${STEERED}`)
      assert.strictEqual(summary(events).at(-1), 'TurnEnded ok')
    }).pipe(Effect.scoped, soon),
  )

for (const [file, text] of [
  ['claude-2.1.358-stop-subagent.jsonl', 'delegate twice'],
  ['claude-2.1.358-stop-subagent-behind.jsonl', 'delegate twice behind'],
] as const)
  it.live(`${file}: one of two subagents is stopped, and the other reports`, () =>
    Effect.gen(function* () {
      const session = yield* openSession(OPTIONS, replay(file).launcher, null, [])
      const events = yield* stopSubagentScenario(session, text)
      const last = new Map(
        events.flatMap((event) =>
          event._tag === 'ItemUpdated' && event.item.content._tag === 'Subagent'
            ? [[event.item.content.name, { status: event.item.status, ...event.item.content }] as const]
            : [],
        ),
      )
      const subagent = { _tag: 'Subagent' as const }
      assert.deepStrictEqual(last.get('Long'), {
        ...{ ...subagent, status: 'interrupted', name: 'Long', prompt: 'subagent long' },
        ...{ steps: ['sleep 40; touch never'], result: '', model: 'Haiku 5.5' },
      })
      assert.deepStrictEqual(last.get('Short'), {
        ...{ ...subagent, status: 'completed', name: 'Short', prompt: 'subagent short' },
        ...{ steps: ['sleep 6; touch short'], result: 'Reply to subagent short' },
      })
      assert.strictEqual(summary(events).at(-1), 'TurnEnded ok')
    }).pipe(Effect.scoped, soon),
  )

it.live('a workflow with an agent that fails', () =>
  Effect.gen(function* () {
    const session = yield* openSession(OPTIONS, replay('claude-2.1.358-workflow.jsonl').launcher, null, [])
    const events = yield* runTurn(session, 'workflow', 'accept')
    const steps = events.flatMap((event) =>
      event._tag === 'ItemUpdated' && event.item.content._tag === 'Workflow'
        ? [{ content: event.item.content, status: event.item.status }]
        : [],
    )
    const last = steps.at(-1)
    if (!last) return assert.fail('no workflow')
    assert.strictEqual(last.status, 'completed')
    assert.strictEqual(progressOf(last.content, last.status), '3 of 4 done · 1 failed')
    assert.deepStrictEqual(last.content.phases[0]?.failed, [{ name: 'auth', why: 'API Error: 400 The model refused.' }])
    assert.include(
      steps.map(({ content, status }) => progressOf(content, status)),
      '1 of 4 done · 1 failed · Verify',
    )
    const shown = steps.map((step) => JSON.stringify(step))
    assert.strictEqual(new Set(shown).size, shown.length)
    assert.strictEqual(summary(events).at(-1), 'TurnEnded ok')
  }).pipe(Effect.scoped, soon),
)

// Not by a replay: that says all at once, so a request overtakes what tells of its subagent.
for (const file of readdirSync(FIXTURES).filter((name) => /^claude-.*-(turns|steer-subagent)/.test(name)))
  it(`${file}: names the subagents that ask, and only those`, () => {
    const conversation = makeConversation('s', [], '/plans')
    const asked = new Map<unknown, string | undefined>()
    for (const line of readFileSync(join(FIXTURES, file), 'utf8').split('\n')) {
      if (!line.startsWith('< ')) continue
      const message = JSON.parse(line.slice(2))
      if (message.request?.subtype === 'can_use_tool')
        asked.set(message.request.tool_use_id, conversation.subagent(message.request.agent_id))
      else if (!message.type.startsWith('control_')) conversation.receive(message)
    }
    const named = [...asked].filter(([, by]) => by !== undefined)
    assert.deepStrictEqual(named, file.includes('subagent') ? [['nap', 'Helper']] : [['run-3', 'Helper']])
  })

/** A Claude that is signed in and answers requests, except where `silent`; the test says the rest. */
const scripted = (
  account: object = { apiProvider: 'firstParty' },
  silent = '',
  answers: Record<string, () => object> = {},
) => {
  const sent: Array<Line> = []
  const claude = fakeClaude((line, say) => {
    sent.push(line)
    if (line.type !== 'control_request' || line.request?.subtype === silent) return
    const subtype = line.request?.subtype ?? ''
    const response = answers[subtype]?.() ?? (subtype === 'initialize' ? { account, settings_applied: true } : {})
    const { request_id } = line
    say({
      type: 'control_response',
      response:
        response instanceof Error
          ? { subtype: 'error', request_id, error: response.message }
          : { subtype: 'success', request_id, response },
    })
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

  it.effect('has Claude guess no next message once the user switched that off', () =>
    Effect.gen(function* () {
      const { launcher, sent } = scripted()
      let on = true
      const may = Effect.sync(() => on)
      const begin = openSession(OPTIONS, launcher, null, [], undefined, undefined, false, false, may)
      const session = yield* begin
      const guesses = () => sent.at(-1)?.skip_prompt_suggestion !== true
      assert.strictEqual(sent[0]?.request?.promptSuggestions, true)
      yield* session.sendTurn('hi', UNSET, [])
      yield* settle
      assert.isTrue(guesses())
      on = false
      yield* session.sendTurn('hi', UNSET, [])
      yield* settle
      assert.isFalse(guesses())
      const other = scripted()
      yield* openSession(OPTIONS, other.launcher, null, [], undefined, undefined, false, false, may)
      assert.notStrictEqual(other.sent[0]?.request?.promptSuggestions, true)
    }),
  )

  it.effect('lets a command in the background run for a day', () =>
    Effect.gen(function* () {
      const { launcher } = scripted()
      let env: Record<string, string | undefined> = {}
      const spawn: Launcher['spawn'] = (options) => {
        env = options.env
        return launcher.spawn()
      }
      yield* openSession(OPTIONS, { ...launcher, spawn }, null, [])
      const { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: unasked, BASH_MAX_TIMEOUT_MS: most } = env
      assert.deepStrictEqual([unasked, most], ['86400000', '86400000'])
    }).pipe(Effect.scoped),
  )

  it.effect('asks before Claude writes the shared memory, unless that is granted or it has full access', () =>
    Effect.gen(function* () {
      const settings = (allow: ReadonlyArray<string>) => ({
        ...OPTIONS.settings,
        permissions: { allow: [...OPTIONS.settings.permissions.allow, ...allow] },
      })
      const decided = Effect.fnUntraced(function* (
        options: Partial<Options>,
        alone?: { mode: string; isStrange?: boolean },
      ) {
        const { launcher, say, sent } = scripted(undefined, '', { set_permission_mode: () => ({ mode: alone?.mode }) })
        const session = yield* openSession(
          ...([{ ...OPTIONS, cwd: '/', ...options }, launcher, null, [], undefined, undefined] as const),
          alone?.isStrange,
        )
        if (alone) yield* session.sendTurn('one', UNSET, [], [], false, undefined, false, true)
        const about = { hook_event_name: 'PreToolUse', tool_use_id: 't', cwd: '/' }
        const use = (request_id: string, callback_id: string, tool_name: string, tool_input: object) =>
          say({
            ...{ type: 'control_request', request_id },
            request: { subtype: 'hook_callback', callback_id, input: { ...about, tool_name, tool_input } },
          })
        for (const file_path of ['/fixture/memory/tea.md', '/fixture/memory/deep/tea.md', '/fixture/other.md'])
          use(file_path, 'hook_2', 'Write', { file_path })
        for (const command of ['echo hi >> /fixture/memory/tea.md', 'cat /fixture/memory/tea.md', 'echo hi > tea.md'])
          use(command, 'hook_0', 'Bash', { command })
        yield* settle
        const answers = sent.filter(({ type }) => type === 'control_response').map(({ response }) => response as Json)
        const asked = answers.flatMap(({ request_id, response }) =>
          (response as { hookSpecificOutput?: Json }).hookSpecificOutput?.permissionDecision === 'ask'
            ? [request_id]
            : [],
        )
        return asked.sort()
      })
      assert.deepStrictEqual(yield* decided({}), [
        ...['/fixture/memory/deep/tea.md', '/fixture/memory/tea.md'],
        'echo hi >> /fixture/memory/tea.md',
      ])
      assert.isEmpty(yield* decided({ settings: settings(['Edit(//fixture/memory/**)']) }))
      assert.isEmpty(yield* decided({ permissionMode: 'bypassPermissions' }))
      // Nobody could answer, so a card would stop a schedule, also where Claude has no auto mode.
      for (const alone of [{ mode: 'auto' }, { mode: 'default' }, { mode: 'auto', isStrange: true }])
        assert.isEmpty(yield* decided({}, alone), JSON.stringify(alone))
    }).pipe(Effect.scoped),
  )

  it.effect('lets only the main agent tell its steps', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      yield* openSession(OPTIONS, launcher, null, [])
      const about = { hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthside__steps', tool_input: { next: true } }
      const ask = (id: string, rest: object = {}) => ({
        type: 'control_request',
        request_id: id,
        request: { subtype: 'hook_callback', callback_id: 'hook_0', input: { ...about, tool_use_id: id, ...rest } },
      })
      say(ask('main'), ask('sub', { agent_id: 'a' }))
      yield* settle
      const answers = sent.filter(({ type }) => type === 'control_response').map(({ response }) => response as Json)
      const decided = answers.map(({ request_id, response }) => [
        request_id,
        (response as { hookSpecificOutput?: Json }).hookSpecificOutput?.permissionDecision,
      ])
      assert.deepStrictEqual(decided, [
        ['main', undefined],
        ['sub', 'deny'],
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('tells the usage of its plan, unless Claude has no answer', () =>
    Effect.gen(function* () {
      const five_hour = { utilization: 12, resets_at: null }
      let answer: object = { rate_limits_available: true, rate_limits: { five_hour } }
      const { launcher } = scripted(undefined, '', { get_usage: () => answer })
      const { usage } = yield* openSession(OPTIONS, launcher, null, [])
      const limits = [{ period: '5 hours', model: null, percent: 12, resetsAt: null }]
      assert.deepStrictEqual(yield* usage, { limits, allowed: true })
      answer = { rate_limits_available: true }
      assert.include((yield* Effect.flip(usage)).message, 'no answer')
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

  it.effect('gives a message the id that a copy of the conversation is cut at', () =>
    Effect.gen(function* () {
      const { launcher, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* session.sendTurn('hi', UNSET, [], [], false, ItemId.make('m'))
      yield* settle
      assert.strictEqual(sent.find(({ type }) => type === 'user')?.uuid, 'm')
    }),
  )

  it.effect('says which message is the user’s own, as only there a word can start a workflow', () =>
    Effect.gen(function* () {
      const { launcher, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* session.sendTurn('ultracode: look', UNSET, [], [], false, undefined, true)
      yield* session.sendTurn('ultracode: look', UNSET, [])
      yield* settle
      const messages = sent.filter(({ type }) => type === 'user')
      assert.deepStrictEqual(
        messages.map(({ origin }) => origin),
        [{ kind: 'human' }, undefined],
      )
    }),
  )

  it.effect('goes on past messages it can’t read, and says so once', () =>
    Effect.gen(function* () {
      const { launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      yield* session.sendTurn('hi', UNSET, [])
      const answer = { type: 'assistant', uuid: 'a', parent_tool_use_id: null }
      say(running, system('init'), { ...answer, message: {} })
      say({ ...answer, message: { content: [{ type: 'text', text: 'Hello' }] } }, idle)
      yield* settle
      assert.deepStrictEqual(summary(events), ['TurnStarted', 'Notice', 'AgentMessage completed Hello', 'TurnEnded ok'])
    }).pipe(Effect.scoped),
  )

  it.live('reads the end of output that was too long for Claude, and goes on where it can’t', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'output-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true })),
      )
      const file = (name: string, text: string) => {
        writeFileSync(join(dir, name), text)
        return join(dir, name)
      }
      const paths = [
        file('lines', `${'é line\n'.repeat(20_000)}THE END\n`),
        file('one', `${'é'.repeat(80_000)}!`),
        file('short', 'all\nof it\n'),
        file('cut', `${'é'.repeat(80_000)}sa`),
        dir,
        join(dir, 'gone'),
      ]
      const { launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const about = { uuid: 'a', parent_tool_use_id: null, session_id: 's' }
      say(running, init)
      for (const [index, persistedOutputPath] of paths.entries()) {
        const id = `t${index}`
        const use = { type: 'tool_use', id, name: 'Bash', input: { command: 'x' } }
        const result = { type: 'tool_result', tool_use_id: id, content: '<persisted-output>' }
        say({ ...about, type: 'assistant', message: { content: [use] } })
        // Claude tells the size of all of the output, but only saves so much of it.
        const persistedOutputSize = persistedOutputPath.endsWith('cut') ? 80_000_009 : 10
        const value = { stdout: 'start', stderr: '', persistedOutputPath, persistedOutputSize }
        say({ ...about, type: 'user', message: { role: 'user', content: [result] }, tool_use_result: value })
      }
      say(idle)
      const events = yield* session.events.pipe(
        Stream.takeUntil((event) => event._tag === 'TurnEnded'),
        Stream.runCollect,
      )
      const [lines = '', one = '', short, cut = '', ...rest] = [...events].flatMap((event) =>
        event._tag === 'ItemUpdated' && event.item.status === 'completed' && event.item.content._tag === 'Command'
          ? [event.item.content.output]
          : [],
      )
      assert.match(lines, /^\[…\]\n(é line\n)+THE END\n$/)
      assert.match(one, /^\[…\]\né+!$/)
      for (const text of [lines, one, cut]) assert.isBelow(text.length, 100_000)
      assert.strictEqual(short, 'all\nof it\n')
      assert.match(cut, /^\[…\]\né+sa\nClaude cut this output off here\.$/)
      const unread = 'start\nClaude cut this output off here.'
      assert.deepStrictEqual(rest, [unread, unread])
    }).pipe(Effect.scoped, soon),
  )

  it.effect('asks with the change to the file as it is, unless it is stopped while that is read', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'ahead-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true })),
      )
      const file_path = join(dir, 'a.ts')
      writeFileSync(file_path, 'a\n')
      const { launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const ask = (id: string) => ({
        type: 'control_request',
        request_id: id,
        request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path, content: 'b\n' }, tool_use_id: id },
      })
      say(ask('stopped'), { type: 'control_cancel_request', request_id: 'stopped' }, ask('asked'))
      while (events.length === 0) yield* settle
      yield* settle
      assert.deepStrictEqual(
        events.map((event) => event._tag === 'ApprovalRequested' && event.approval),
        [
          {
            _tag: 'Action',
            id: ApprovalId.make('asked'),
            item: ItemId.make('asked'),
            title: 'Write this file?',
            detail: '',
            reason: null,
            options: ['accept', 'decline'],
            changes: [{ path: file_path, kind: 'update', diff: '@@ -1,1 +1,1 @@\n-a\n+b' }],
          },
        ],
      )
    }).pipe(Effect.scoped),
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
      yield* session.sendTurn('hi', UNSET, [])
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
      yield* session.sendTurn('again', UNSET, [])
      say(running, init)
      yield* settle
      assert.strictEqual(interrupts(), 2)
    }),
  )

  it.effect('leaves the last step after a Stop while Claude, done with its reply, waits for background work', () =>
    Effect.gen(function* () {
      const { launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const said = { parent_tool_use_id: null, session_id: 's', uuid: 'u' }
      const input = { steps: ['Review'] }
      const reply = [
        {
          ...{ type: 'assistant', ...said },
          message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'mcp__hearthside__steps', input }] },
        },
        {
          ...{ type: 'user', ...said },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'Shown' }] },
        },
        { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: '', ...said },
      ]
      const plans = () =>
        events.flatMap((event) =>
          event._tag === 'ItemUpdated' && event.item.content._tag === 'Plan'
            ? event.item.content.steps.map(({ status }) => status)
            : [],
        )
      yield* session.sendTurn('hi', UNSET, [])
      say(running, init, ...reply)
      yield* settle
      yield* session.interrupt
      // Claude has no second result for it.
      say(system('task_notification', { task_id: 'w', tool_use_id: 'w', status: 'stopped', summary: 'Look' }), idle)
      yield* settle
      assert.strictEqual(events.at(-1)?._tag, 'TurnEnded')
      assert.deepStrictEqual(plans(), ['running'])
      // The next turn must not inherit it.
      yield* session.sendTurn('again', UNSET, [])
      say(running, init, ...reply, idle)
      yield* settle
      assert.deepStrictEqual(plans(), ['running', 'running', 'completed'])
    }),
  )

  it.effect('gets images beside the text, which it need not have', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'images-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true })),
      )
      const file = join(dir, 'a.jpg')
      writeFileSync(file, 'abc')
      const { launcher, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* session.sendTurn('/look', UNSET, ['news'], [file])
      yield* session.sendTurn(' \n', UNSET, [], [file])
      const gone = yield* Effect.flip(session.sendTurn('hi', UNSET, [], [join(dir, 'b.png')]))
      assert.include(gone.message, 'no longer there')
      yield* settle
      const image = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'YWJj' } }
      const text = (text: string) => ({ type: 'text', text })
      assert.deepStrictEqual(
        sent.flatMap(({ message, type }) => (type === 'user' ? [(message as Json).content] : [])),
        [[image, text('news'), text('/look')], [image]],
      )
    }),
  )

  it.effect('does not keep a Stop that comes just after the turn', () =>
    Effect.gen(function* () {
      const { interrupts, launcher, say } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* listen(session)
      yield* session.sendTurn('hi', UNSET, [])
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

  it.effect('kills a Claude that never starts the turn it should stop', () =>
    Effect.gen(function* () {
      const { launcher } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const ended = yield* Effect.forkChild(Effect.exit(Stream.runDrain(session.events)))
      yield* session.sendTurn('hi', UNSET, [])
      yield* session.interrupt
      yield* settle
      yield* TestClock.adjust('6 seconds')
      assert.strictEqual((yield* Fiber.join(ended))._tag, 'Failure')
    }),
  )

  it.effect('knows that a recurring timer goes on after a turn at whose end Claude tells nothing', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const [, callback_id] = /"Stop":\[\{"hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ?? []
      const state = (state: string) => ({ type: 'system', subtype: 'session_state_changed', state })
      const tell = (session_crons: ReadonlyArray<object>) => {
        const input = { hook_event_name: 'Stop', stop_hook_active: false, session_crons }
        const request = { subtype: 'hook_callback', callback_id, input }
        say({ type: 'control_request', request_id: `${sent.length}`, request })
        return settle
      }
      const endUntold = Effect.suspend(() => {
        events.length = 0
        say(state('running'), state('idle'))
        return Effect.as(settle, events)
      })
      const timers = () => events.flatMap((event) => (event._tag === 'TimerChanged' ? [event.timer] : []))
      const once = { id: '1', recurring: false, next_fire_at: 5 }
      const often = { id: '2', recurring: true, next_fire_at: 10 }

      yield* tell([once, often])
      yield* endUntold
      assert.deepStrictEqual(timers(), [])
      yield* TestClock.adjust('5 millis')
      yield* endUntold
      assert.deepStrictEqual(timers(), [{ at: 10 }])
      yield* TestClock.adjust('5 millis')
      yield* endUntold
      assert.deepStrictEqual(timers(), [{ at: null }])
      yield* endUntold
      assert.deepStrictEqual(timers(), [])
      yield* tell([{ ...often, next_fire_at: 20 }])
      assert.deepStrictEqual(timers(), [{ at: 20 }])
    }),
  )

  it.effect('is no longer needed for a timer that went off, also when that turn was stopped', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* listen(session)
      const [, callback_id] = /"Stop":\[\{"hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ?? []
      const state = (state: string) => ({ type: 'system', subtype: 'session_state_changed', state })
      /** Lets a turn end after which Claude has these timers. */
      const endWith = (session_crons: ReadonlyArray<object>) => {
        const input = { hook_event_name: 'Stop', stop_hook_active: false, session_crons }
        const request = { subtype: 'hook_callback', callback_id, input }
        say(state('running'), { type: 'control_request', request_id: `${sent.length}`, request })
        return Effect.andThen(
          settle,
          Effect.andThen(
            Effect.sync(() => say(state('idle'))),
            settle,
          ),
        )
      }
      /** Claude tells nothing then. */
      const stopped = (...said: ReadonlyArray<object>) =>
        Effect.gen(function* () {
          say(state('running'), ...said)
          yield* settle
          yield* session.interrupt
          say(state('idle'))
          yield* settle
          return yield* session.isNeeded
        })
      const create = { type: 'tool_use', id: 'c', name: 'CronCreate', input: {} }
      const setsOne = {
        type: 'assistant',
        uuid: 'u',
        parent_tool_use_id: null,
        message: { id: 'm', content: [create] },
      }

      yield* endWith([{ id: '1', recurring: false, next_fire_at: 5 }])
      assert.isTrue(yield* session.isNeeded)
      assert.isTrue(yield* stopped())
      yield* TestClock.adjust('5 millis')
      assert.isFalse(yield* stopped())
      yield* endWith([{ id: '2', recurring: true, next_fire_at: 5 }])
      assert.isTrue(yield* stopped())
      // An older Claude doesn't say when.
      yield* endWith([{ id: '3' }])
      assert.isTrue(yield* stopped())
      yield* endWith([])
      assert.isFalse(yield* stopped())
      // Set in the very turn that was stopped, so Claude has yet to tell of it.
      assert.isTrue(yield* stopped(setsOne))
      assert.isTrue(yield* stopped())
      yield* endWith([])
      assert.isFalse(yield* session.isNeeded)
    }),
  )

  it.effect('is needed while it has a timer, which it tells after each turn', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const [, callback_id] = /"Stop":\[\{"hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ?? []
      const endWith = (session_crons?: ReadonlyArray<object>) => {
        const input = { hook_event_name: 'Stop', stop_hook_active: false, session_crons }
        say({
          type: 'control_request',
          request_id: `${sent.length}`,
          request: { subtype: 'hook_callback', callback_id, input },
        })
        return Effect.andThen(settle, session.isNeeded)
      }
      const create = { type: 'tool_use', id: 'c', name: 'CronCreate', input: {} }
      say({ type: 'assistant', uuid: 'u', parent_tool_use_id: null, message: { id: 'm', content: [create] } })
      yield* settle
      assert.isTrue(yield* session.isNeeded)
      assert.isTrue(yield* endWith())
      assert.isTrue(yield* endWith([{ id: '1' }]))
      const at = (next_fire_at: number) => ({ id: '2', next_fire_at })
      assert.isTrue(yield* endWith([{ id: '1' }, at(9), at(5)]))
      assert.isTrue(yield* endWith([at(5)]))
      assert.isFalse(yield* endWith([]))
      assert.deepStrictEqual(
        events.flatMap((event) => (event._tag === 'TimerChanged' ? [event.timer] : [])),
        [{ at: null }, { at: 5 }, null],
      )
      // Nothing that could keep Claude from stopping.
      const answers = sent.filter(({ type }) => type === 'control_response').map((line) => line.response as Json)
      assert.deepStrictEqual(
        answers.map(({ response }) => response),
        [{}, {}, {}, {}, {}],
      )
    }),
  )

  it.effect('awaits a command and a monitor, but not a server, nor what it can’t look into', () =>
    Effect.gen(function* () {
      const { launcher, say } = scripted()
      const isPending = (file: string) => Effect.succeed(file === '/out/tests')
      const { isAwaiting } = yield* openSession(OPTIONS, { ...launcher, isPending }, null, [])
      const answered = (tool_use_result: object, parent_tool_use_id: string | null = null) => ({
        type: 'user',
        uuid: 'u',
        session_id: 's',
        parent_tool_use_id,
        message: { role: 'user', content: [] },
        tool_use_result,
      })
      const left = (id: string) => ({ stdout: '', backgroundTaskId: id, backgroundOutputPath: `/out/${id}` })
      const withTasks = (...ids: ReadonlyArray<string>) => {
        const tasks = ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: id }))
        say(system('background_tasks_changed', { tasks }))
        return Effect.andThen(settle, isAwaiting)
      }
      // The first is a subagent's.
      say(answered(left('tests'), 'agent'), answered(left('server')), answered({ taskId: 'watch', timeoutMs: 9 }))
      assert.isTrue(yield* withTasks('server', 'tests'))
      assert.isTrue(yield* withTasks('server', 'watch'))
      assert.isFalse(yield* withTasks('server', 'other'))
      assert.isFalse(yield* withTasks())
    }),
  )

  it.effect('asks Claude what fills the context, and drops the answer when it was cleared meanwhile', () =>
    Effect.gen(function* () {
      const usage = { totalTokens: 12, categories: [], mcpTools: [], memoryFiles: [] }
      const { launcher, say } = scripted(undefined, '', { get_context_usage: () => usage })
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const contexts = () => events.flatMap((event) => (event._tag === 'ContextUsed' ? [event.context] : []))
      const says = (event: object) => ({ type: 'stream_event', session_id: 's', uuid: 'u', event })
      say(
        system('init', { mcp_servers: [], model: 'big' }),
        says({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 10 } } }),
        says({ type: 'message_delta', usage: { output_tokens: 1 } }),
        { type: 'result', subtype: 'success', session_id: 's', modelUsage: { big: { contextWindow: 200 } } },
      )
      yield* settle
      assert.deepStrictEqual(contexts(), [
        { used: 11, size: 200 },
        { used: 12, size: 200, parts: [] },
      ])
      say(says({ type: 'message_delta', usage: { output_tokens: 1 } }), { type: 'conversation_reset', session_id: 's' })
      yield* settle
      assert.deepStrictEqual(contexts().slice(2), [{ used: 12, size: 200, parts: [] }, null])
    }),
  )

  it.effect('forgets what filled the context when Claude makes the conversation shorter', () =>
    Effect.gen(function* () {
      const usage = { totalTokens: 90, categories: [], mcpTools: [], memoryFiles: [] }
      const { launcher, say } = scripted(undefined, '', { get_context_usage: () => usage })
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const says = (event: object) => ({ type: 'stream_event', session_id: 's', uuid: 'u', event })
      say(
        system('init', { mcp_servers: [], model: 'big' }),
        says({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 90 } } }),
        { type: 'result', subtype: 'success', session_id: 's', modelUsage: { big: { contextWindow: 200 } } },
      )
      yield* settle
      const before = events.length
      say(system('compact_boundary', { compact_metadata: { trigger: 'auto', pre_tokens: 90, post_tokens: 20 } }))
      yield* settle
      const told = events.slice(before).filter((event) => event._tag === 'ContextUsed')
      assert.deepStrictEqual(told[0]?.context, { used: 20, size: 200 })
      assert.deepInclude(events.slice(before), { _tag: 'StartedOver', readsMemory: true })
    }),
  )

  it.effect('keeps the summary that Claude goes on with, but not that of a subagent', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const events = yield* listen(yield* openSession(OPTIONS, launcher, null, []))
      const [, callback_id] = /"PostCompact":\[\{"hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ?? []
      const hook = (compact_summary: string, more: object = {}) => {
        const input = { hook_event_name: 'PostCompact', trigger: 'auto', compact_summary, ...more }
        return {
          type: 'control_request',
          request_id: `h${compact_summary.length}`,
          request: { subtype: 'hook_callback', callback_id, input },
        }
      }
      const boundary = (more: object = {}) =>
        system('compact_boundary', { compact_metadata: { trigger: 'auto', pre_tokens: 90, post_tokens: 20, ...more } })
      const told = Effect.fnUntraced(function* (...lines: ReadonlyArray<object>) {
        events.length = 0
        say(...lines)
        yield* settle
        return events.flatMap((event) => (event._tag === 'Notice' ? [event.summary] : []))
      })
      const kept = { preserved_messages: { anchor_uuid: 'a', uuids: ['b'] } }
      const said = '<analysis>Hm</analysis>\n\n<summary>\n1. Intent:\n   \u001b[1mMove\u001b[0m\u0000 it\n</summary>\n'
      assert.deepStrictEqual(yield* told(hook(said), boundary(kept)), [
        { text: '1. Intent:\n   Move it', keptLast: true },
      ])
      // Of the one before nothing is left.
      assert.deepStrictEqual(yield* told(boundary(kept)), [undefined])
      assert.deepStrictEqual(yield* told(hook('Bare'), boundary()), [{ text: 'Bare', keptLast: false }])
      assert.deepStrictEqual(yield* told(hook('<summary> </summary>'), boundary()), [undefined])
      assert.deepStrictEqual(yield* told(hook('Its own', { agent_id: 'a' })), [])
      assert.deepStrictEqual(yield* told(boundary()), [undefined])
    }),
  )

  /** What it answers changes with the test. */
  const measured = Effect.fnUntraced(function* (resume: string | null = null) {
    const answer = { totalTokens: 12, rawMaxTokens: 200, categories: [], mcpTools: [], memoryFiles: [] }
    let asked = 0
    let answers = true
    const claude = scripted(undefined, '', {
      get_context_usage: () => {
        asked++
        return answers ? { ...answer } : new Error('Unknown')
      },
    })
    const events = yield* listen(yield* openSession(OPTIONS, claude.launcher, resume, []))
    const contexts = () => events.flatMap((event) => (event._tag === 'ContextUsed' ? [event.context] : []))
    const says = (event: object) => ({ type: 'stream_event', session_id: 's', uuid: 'u', event })
    const request = (input_tokens: number) => [
      says({ type: 'message_start', message: { id: 'm', usage: { input_tokens } } }),
      says({ type: 'message_delta', usage: { output_tokens: 1 } }),
    ]
    const setAnswers = (value: boolean) => {
      answers = value
    }
    return { answer, asked: () => asked, contexts, request, say: claude.say, setAnswers }
  })
  const using = (model: string) => system('init', { mcp_servers: [], model })

  it.effect('tells how full the context is from the first request on, also with another model', () =>
    Effect.gen(function* () {
      const { answer, contexts, request, say } = yield* measured()
      say(using('big'), ...request(11))
      yield* settle
      assert.deepStrictEqual(contexts(), [{ used: 12, size: 200, parts: [] }])
      Object.assign(answer, { totalTokens: 21, rawMaxTokens: 100 })
      say(using('small'), ...request(20))
      yield* settle
      assert.deepStrictEqual(contexts().slice(1), [null, { used: 21, size: 100, parts: [] }])
    }),
  )

  it.effect('keeps to the window that Claude shortens by, which can be smaller than the model’s', () =>
    Effect.gen(function* () {
      const { contexts, request, say } = yield* measured()
      say(using('big'), ...request(11))
      yield* settle
      say({ type: 'result', subtype: 'success', session_id: 's', modelUsage: { big: { contextWindow: 1000 } } })
      yield* settle
      assert.deepStrictEqual([...new Set(contexts().map((context) => context?.size))], [200])
    }),
  )

  it.effect('tells at once how much is left in a conversation that is made shorter just after a restart', () =>
    Effect.gen(function* () {
      const { contexts, say } = yield* measured('old')
      say(
        using('big'),
        system('compact_boundary', { compact_metadata: { trigger: 'auto', pre_tokens: 90, post_tokens: 12 } }),
      )
      yield* settle
      assert.deepStrictEqual(contexts(), [{ used: 12, size: 200, parts: [] }])
    }),
  )

  it.effect('waits for the end of the turn when Claude doesn’t say how much fits, and asks once per request', () =>
    Effect.gen(function* () {
      const { asked, contexts, request, say, setAnswers } = yield* measured()
      setAnswers(false)
      say(using('big'), ...request(11), system('status', { status: null }), system('status', { status: null }))
      yield* settle
      assert.deepStrictEqual([contexts(), asked()], [[], 1])
      setAnswers(true)
      say(...request(11))
      yield* settle
      assert.deepStrictEqual([contexts(), asked()], [[{ used: 12, size: 200, parts: [] }], 2])
    }),
  )

  it.effect('drops what Claude says of a conversation that was cleared, or of another model', () =>
    Effect.gen(function* () {
      const { contexts, request, say } = yield* measured()
      say(using('big'), ...request(11), { type: 'conversation_reset', session_id: 's' })
      yield* settle
      assert.deepStrictEqual(contexts(), [null])
      say(...request(11), using('small'))
      yield* settle
      assert.isNull(contexts().at(-1))
    }),
  )

  it.effect('changes the model and effort only when they are different from the last turn', () =>
    Effect.gen(function* () {
      const { launcher, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const flags = () => sent.flatMap((line) => (line.request?.settings ? [line.request.settings] : [])).slice(1)
      yield* session.sendTurn('one', UNSET, [])
      yield* settle
      assert.deepStrictEqual(flags(), [])
      const settings = { model: 'opus', effort: 'max', speed: null, ultracode: true }
      yield* session.sendTurn('two', settings, [])
      yield* settle
      yield* session.sendTurn('three', settings, [])
      yield* settle
      yield* session.sendTurn('four', { ...settings, speed: 'fast', ultracode: false }, [])
      yield* settle
      assert.deepStrictEqual(flags(), [
        { model: 'opus', effortLevel: 'max', ultracode: true },
        { model: 'opus', effortLevel: 'max', fastMode: true, ultracode: false },
      ])
      // The change has to reach Claude before the message it is for.
      const order = sent.map((line) => (line.type === 'user' ? 'message' : line.request?.subtype))
      assert.deepStrictEqual(order.slice(-5), [
        'apply_flag_settings',
        'message',
        'message',
        'apply_flag_settings',
        'message',
      ])
    }),
  )

  it.effect('lists models with what the account and each model can do', () =>
    Effect.gen(function* () {
      const efforts = { supportedEffortLevels: ['low', 'xhigh'] }
      const row = (value: string, resolvedModel: string, rest: object) => ({
        value,
        resolvedModel,
        displayName: value,
        ...rest,
      })
      const models = [
        row('default', 'opus-9', efforts),
        row('opus', 'opus-9', { ...efforts, supportsFastMode: true }),
        row('tiny', 'tiny-1', {}),
      ]
      let current: Json = { model: 'opus-9', effort: 'xhigh', ultracode: true, ultracodeAvailable: true }
      const { launcher } = scripted(undefined, '', {
        initialize: () => ({ account: {}, settings_applied: true, models }),
        get_settings: () => ({ applied: current }),
        // Only seen when Claude is asked about a model, after its own settings were read.
        apply_flag_settings: () => {
          current = { model: 'x', effort: 'low', ultracode: false, ultracodeAvailable: false }
          return {}
        },
      })
      const catalog = yield* listModels({ cwd: '/', pathToClaudeCodeExecutable: '/claude' }, launcher)
      assert.deepStrictEqual(catalog.defaults, { model: 'opus', effort: 'xhigh', speed: null, ultracode: true })
      assert.deepStrictEqual(
        catalog.models.map((m) => [m.id, m.efforts, m.defaultEffort, m.speeds.map(({ id }) => id), m.ultracode]),
        [
          ['opus', ['low', 'xhigh'], 'low', ['standard', 'fast'], false],
          ['tiny', [], 'low', [], false],
        ],
      )
    }),
  )

  it.effect('tells the limits of the plan, and of single models', () =>
    Effect.gen(function* () {
      const options = { cwd: '/', pathToClaudeCodeExecutable: '/claude' }
      const limits = {
        five_hour: null,
        seven_day: { utilization: 27, resets_at: '2026-12-28T12:00:00+00:00' },
        model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: null }],
      }
      const { launcher, sent } = scripted(undefined, '', { get_usage: () => ({ rate_limits: limits }) })
      assert.deepStrictEqual((yield* readUsage(options, launcher)).limits, [
        { period: 'Week', model: null, percent: 27, resetsAt: Date.UTC(2026, 11, 28, 12) },
        { period: 'Week', model: 'Fable', percent: 3, resetsAt: null },
      ])
      assert.isEmpty(sent.filter(({ type }) => type === 'user'))
      const withKey = scripted(undefined, '', { get_usage: () => ({ rate_limits: null }) })
      assert.deepStrictEqual((yield* readUsage(options, withKey.launcher)).limits, [])
      const down = scripted(undefined, '', { get_usage: () => ({ rate_limits_available: true, rate_limits: null }) })
      assert.include((yield* Effect.flip(readUsage(options, down.launcher))).message, 'did not tell its usage')
    }),
  )

  it.effect('does without what an undocumented request would have told', () =>
    Effect.gen(function* () {
      const models = [
        {
          value: 'opus',
          resolvedModel: 'o',
          displayName: 'Opus',
          supportedEffortLevels: ['xhigh'],
          supportsFastMode: true,
        },
      ]
      const { launcher } = scripted(undefined, '', {
        initialize: () => ({ account: {}, settings_applied: true, models, fast_mode_disabled_reason: 'free' }),
        get_settings: () => new Error('unknown request'),
      })
      const { defaults, models: listed } = yield* listModels(
        { cwd: '/', pathToClaudeCodeExecutable: '/claude' },
        launcher,
      )
      assert.deepStrictEqual(defaults, UNSET)
      assert.deepInclude(listed[0], { defaultEffort: null, ultracode: true, speeds: [] })
    }),
  )

  it.effect('does not list models without a sign-in', () =>
    Effect.gen(function* () {
      const { launcher } = scripted({ tokenSource: 'none' })
      const error = yield* Effect.flip(listModels({ cwd: '/', pathToClaudeCodeExecutable: '/claude' }, launcher))
      assert.include(error.message, 'not signed in')
    }),
  )

  const says = (id: string, state: string) => ({ type: 'command_lifecycle', command_uuid: id, state })
  /** A Claude at work, which says what becomes of messages. */
  const atWork = Effect.gen(function* () {
    const claude = scripted()
    const session = yield* openSession(OPTIONS, claude.launcher, null, [])
    const events = yield* listen(session)
    yield* session.sendTurn('one', UNSET, [])
    claude.say(running, system('init', { mcp_servers: [], capabilities: ['msg_lifecycle_v1'] }))
    yield* settle
    const steer = (id: string, text = id) => session.steer(QueuedId.make(id), text, [])
    return { ...claude, session, steer, tags: () => events.map(({ _tag }) => _tag), events }
  })

  it.effect('goes on in the same turn with a message that arrives as it ends', () =>
    Effect.gen(function* () {
      const { events, say, sent, steer, tags } = yield* atWork
      yield* steer('a')
      yield* settle
      assert.deepInclude(sent.at(-1), { uuid: 'a', priority: 'now', message: { role: 'user', content: 'a' } })
      const failed = { type: 'result', subtype: 'error', is_error: true, errors: ['Offline.'], session_id: 's' }
      say(failed, idle, running, says('a', 'queued'), says('a', 'started'))
      yield* settle
      assert.deepStrictEqual(tags(), ['TurnStarted', 'Steered'])
      say(says('a', 'completed'), idle)
      yield* settle
      assert.deepStrictEqual(events.slice(2), [{ _tag: 'TurnEnded', failure: null }])
    }),
  )

  it.effect('ends as the newest result says, as Claude may go on after a failure', () =>
    Effect.gen(function* () {
      const { events, say } = yield* atWork
      const ending = Effect.fnUntraced(function* (...lines: ReadonlyArray<object>) {
        events.length = 0
        say(...lines, idle)
        yield* settle
        const told = events.flatMap(
          (event): ReadonlyArray<unknown> =>
            event._tag === 'Notice' ? [event.text] : event._tag === 'TurnEnded' ? [event.failure] : [],
        )
        say(running)
        yield* settle
        return told
      })
      const result = (rest: object) => ({ type: 'result', subtype: 'success', session_id: 's', result: '', ...rest })
      const good = result({ is_error: false })
      const failed = result({ is_error: true, api_error_status: 529, result: 'Overloaded.' })
      const aborted = result({ is_error: true, terminal_reason: 'aborted_streaming' })
      const failure = { reason: 'Overloaded.', obstacle: { _tag: 'Busy' } }
      // A subagent in the background reported after it.
      assert.deepStrictEqual(yield* ending(failed, good), ['Overloaded.', null])
      assert.deepStrictEqual(yield* ending(failed, aborted), ['Overloaded.', null])
      // Above what Claude then says.
      const start = { type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } }
      const answer = { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'Done.' }] } }
      yield* ending(failed, ...[start, answer].map((it) => ({ ...it, parent_tool_use_id: null, uuid: 'a' })), good)
      assert.deepStrictEqual(
        events.slice(0, -1).map(({ _tag }) => _tag),
        ['Notice', 'ItemUpdated', 'TurnEnded'],
      )
      assert.deepStrictEqual(yield* ending(good, failed), [failure])
      assert.deepStrictEqual(yield* ending(failed, failed), [failure])
      const limited = result({ is_error: true, api_error_status: 429, result: 'You’ve hit your weekly limit.' })
      assert.deepStrictEqual(yield* ending(limited, good), ['You’ve hit your weekly limit.', null])
    }),
  )

  it.effect('does not give the next turn a message that was for the one before', () =>
    Effect.gen(function* () {
      const { say, sent, session } = yield* atWork
      // Takes a moment to read.
      const path = join(import.meta.dirname, '../src/main/icon.png')
      const late = yield* Effect.forkChild(Effect.flip(session.steer(QueuedId.make('a'), 'a', [path])), {
        startImmediately: true,
      })
      say(idle, running)
      yield* Fiber.join(late)
      assert.isFalse(sent.some(({ uuid }) => uuid === 'a'))
    }),
  )

  it.effect('takes back at Stop what it has yet to read, and only that', () =>
    Effect.gen(function* () {
      const { say, sent, session, steer, tags } = yield* atWork
      yield* steer('a')
      yield* steer('b')
      say(says('a', 'started'))
      yield* settle
      const before = sent.length
      yield* session.interrupt
      yield* settle
      assert.deepStrictEqual(
        sent.slice(before).map(({ request }) => [request?.subtype, request?.message_uuid]),
        [
          ['cancel_async_message', 'b'],
          ['interrupt', undefined],
        ],
      )
      // Also when it was idle before it knew of it.
      say(idle, says('b', 'cancelled'))
      yield* settle
      assert.deepStrictEqual(tags(), ['TurnStarted', 'Steered', 'TurnEnded'])
    }),
  )

  it.effect('does not stop the next turn, when this one ends while Stop still takes back a message', () =>
    Effect.gen(function* () {
      const claude = scripted({}, 'cancel_async_message')
      const session = yield* openSession(OPTIONS, claude.launcher, null, [])
      yield* session.sendTurn('one', UNSET, [])
      claude.say(running, system('init', { mcp_servers: [], capabilities: ['msg_lifecycle_v1'] }))
      yield* settle
      yield* session.steer(QueuedId.make('a'), 'a', [])
      yield* settle
      yield* Effect.forkChild(session.interrupt)
      yield* settle
      const { request, request_id } = claude.sent.at(-1) ?? {}
      assert.strictEqual(request?.subtype, 'cancel_async_message')
      claude.say(says('a', 'cancelled'), idle)
      yield* settle
      yield* session.sendTurn('two', UNSET, [])
      claude.say({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } })
      yield* settle
      assert.isFalse(claude.sent.some(({ request }) => request?.subtype === 'interrupt'))
    }),
  )

  it.effect(
    'takes no message without a turn, as a command, at a question, or when it would not say what becomes of it',
    () =>
      Effect.gen(function* () {
        const { say, sent, session, steer } = yield* atWork
        for (const text of ['/compact', '/review 12', ' /compact']) yield* Effect.flip(steer('a', text))
        const request = { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'make' }, tool_use_id: 'p' }
        say({ type: 'control_request', request_id: 'r', request })
        yield* settle
        yield* Effect.flip(steer('a'))
        yield* session.respond(ApprovalId.make('p'), 'accept')
        say(idle)
        yield* settle
        yield* Effect.flip(steer('a'))
        say(running, init)
        yield* settle
        yield* Effect.flip(steer('a'))
        assert.isFalse(sent.some(({ uuid }) => uuid === 'a'))
      }),
  )

  it.effect('gives the running turn a message that begins with a path, without a slash at the start of its end', () =>
    Effect.gen(function* () {
      const { sent, steer } = yield* atWork
      for (const text of ['/Users/me/build.log says why', '\n/tmp/a']) {
        yield* steer(text)
        yield* settle
        const content = [text, '(This begins with a path, not a command.)'].map((text) => ({ type: 'text', text }))
        assert.deepInclude(sent.at(-1), { uuid: text, priority: 'now', message: { role: 'user', content } })
      }
    }),
  )

  it.effect('keeps what happened before apart from the message, which may be a /command', () =>
    Effect.gen(function* () {
      const { launcher, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      yield* session.sendTurn('/review', UNSET, ['before'])
      yield* settle
      const content = ['before', '/review'].map((text) => ({ type: 'text', text }))
      assert.deepStrictEqual(sent.at(-1)?.message, { role: 'user', content })
    }),
  )

  it.effect('plans when asked to, shows the plan, and goes back to the mode of the user', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const modes = () =>
        sent.flatMap(({ request }) => (request?.subtype === 'set_permission_mode' ? [request.mode] : []))
      yield* session.sendTurn('one', UNSET, [], [], true)
      yield* session.sendTurn('two', UNSET, [], [], true)
      yield* settle
      assert.deepStrictEqual(modes(), ['plan'])
      const input = { plan: '# Do it', planFilePath: '/p' }
      const copy = { file_path: join(homedir(), '.claude/plans/p.md'), content: '# Do it' }
      const content = [
        { type: 'tool_use', id: 'w', name: 'Write', input: copy },
        { type: 'tool_use', id: 'p', name: 'ExitPlanMode', input },
      ]
      say(running)
      say({ type: 'assistant', message: { id: 'm', role: 'assistant', content }, parent_tool_use_id: null })
      const request = { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input, tool_use_id: 'p' }
      say({ type: 'control_request', request_id: 'r', request })
      yield* settle
      assert.deepStrictEqual(
        events.flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item] : [])),
        [{ id: ItemId.make('p'), status: 'completed', content: { _tag: 'Proposal', text: '# Do it' } }],
      )
      assert.isFalse(events.some((event) => event._tag === 'ApprovalRequested'))
      yield* session.sendTurn('three', UNSET, [])
      yield* settle
      assert.deepStrictEqual(modes(), ['plan', OPTIONS.permissionMode ?? 'default'])
    }),
  )

  it.effect('has a question that it can’t show asked in plain text, and says so', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const request = {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { ask: 'Which?' },
        tool_use_id: 'q',
      }
      say(running)
      yield* settle
      say({ type: 'control_request', request_id: 'r', request })
      yield* settle
      const text = 'Claude asked something that Hearthside can’t show. It was told to ask in plain text.'
      assert.deepStrictEqual(events, [{ _tag: 'TurnStarted' }, { _tag: 'Notice', text }])
      assert.include(JSON.stringify(sent.at(-1)), '"behavior":"deny"')
    }),
  )

  it.effect('sends what the user made of a message, shows that, and tells Claude', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const tool_name = 'mcp__slack__slack_send_message'
      const input = { channel_id: 'C042', thread_ts: '17.4', message: 'It is red.' }
      const message = (type: string, content: object) =>
        say({ type, message: { id: 'm', role: 'user', content: [content] }, parent_tool_use_id: null, session_id: 's' })
      const replyTo = (id: string) =>
        Object(Object(sent.find(({ response }) => Object(response).request_id === id)?.response).response)
      const shown = () =>
        events.flatMap((it) =>
          it._tag === 'ItemUpdated' && it.item.content._tag === 'Tool'
            ? [{ status: it.item.status, input: JSON.parse(it.item.content.input), output: it.item.content.output }]
            : [],
        )
      const [callback_id, failed] = ['PostToolUse', 'PostToolUseFailure'].map(
        (name) =>
          new RegExp(`"${name}":\\[\\{"matcher":"[^"]*","hookCallbackIds":\\["(\\w+)"\\]`).exec(
            JSON.stringify(sent[0]),
          )?.[1],
      )
      const ask = Effect.fnUntraced(function* (id: string, answer: Parameters<Session['respond']>[1]) {
        message('assistant', { type: 'tool_use', id, name: tool_name, input })
        const request = { subtype: 'can_use_tool', tool_name, tool_use_id: id, input }
        say({ type: 'control_request', request_id: `ask ${id}`, request })
        yield* settle
        yield* session.respond(ApprovalId.make(id), answer)
        yield* settle
      })
      const after = Effect.fnUntraced(function* (id: string, tool_input: object, rest: object, callback = callback_id) {
        const hook = { hook_event_name: 'PostToolUse', tool_name, tool_use_id: id, cwd: '/', tool_input, ...rest }
        const request = { subtype: 'hook_callback', callback_id: callback, input: hook }
        say({ type: 'control_request', request_id: `after ${id}`, request })
        yield* settle
        return replyTo(`after ${id}`).hookSpecificOutput
      })
      say(running)
      yield* ask('a', { _tag: 'Rewritten', text: 'It was red.\n' })
      const changed = { ...input, message: 'It was red.\n' }
      assert.deepInclude(replyTo('ask a'), { behavior: 'allow', updatedInput: changed })
      const answer = { type: 'text', text: 'ok 17.5' }
      const { updatedToolOutput } = yield* after('a', changed, { tool_response: [answer] })
      assert.match(updatedToolOutput[0].text, /your version was never sent: It was red\.\n$/)
      assert.deepStrictEqual(updatedToolOutput[1], answer)
      message('user', { type: 'tool_result', tool_use_id: 'a', content: [updatedToolOutput[0], answer] })
      yield* settle
      assert.deepInclude(shown().at(-1), { status: 'completed', input: changed })

      const calls = events.flatMap((event) => (event._tag === 'CallEnded' ? [event.call] : []))
      assert.deepStrictEqual(calls, [{ _tag: 'Tool', tool: 'slack_send_message', input: changed, output: 'ok 17.5' }])

      // As it was: nothing to tell.
      yield* ask('b', 'accept')
      assert.isUndefined(yield* after('b', input, { tool_response: 'ok' }))
      yield* ask('c', { _tag: 'Rewritten', text: 'x' })
      const told = yield* after('c', { ...input, message: 'x' }, { tool_response: 'ok' })
      assert.match(told.updatedToolOutput, /never sent: x\n\nok$/)
      yield* ask('d', { _tag: 'Rewritten', text: 'y' })
      const failure = { hook_event_name: 'PostToolUseFailure', error: 'No' }
      const { additionalContext } = yield* after('d', { ...input, message: 'y' }, failure, failed)
      assert.match(additionalContext, /failed with theirs: y$/)
    }).pipe(Effect.scoped),
  )

  it.effect(
    'tells of every command that is over, also of a workflow’s agent and a failed one, but of no failed tool',
    () =>
      Effect.gen(function* () {
        const { launcher, say } = scripted()
        const session = yield* openSession(OPTIONS, launcher, null, [])
        const events = yield* listen(session)
        const over = Effect.fnUntraced(function* (hook: object, callback_id = 'hook_4') {
          const input = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'x', tool_input: {}, ...hook }
          say({ type: 'control_request', request_id: 'r', request: { subtype: 'hook_callback', callback_id, input } })
          yield* settle
        })
        const failed = { hook_event_name: 'PostToolUseFailure' }
        const before = Date.now()
        const make = { tool_input: { command: 'make' } }
        yield* over({ ...make, agent_id: 'a', duration_ms: 60_000, tool_response: { stdout: 'one', stderr: 'two' } })
        yield* over({ ...make, ...failed, error: 'Exit code 1\nthree' }, 'hook_5')
        yield* over({ ...failed, tool_name: 'mcp__slack__slack_send_message', error: 'no' }, 'hook_5')
        const calls = events.flatMap((event) => (event._tag === 'CallEnded' ? [event.call] : []))
        const file = (file_path: string) => ({ tool_name: 'Write', tool_input: { file_path }, tool_response: {} })
        yield* over({ ...file('/r/a.ts'), agent_id: 'a' })
        yield* over({ ...file('/r/no.ts'), ...failed, error: 'no' }, 'hook_5')
        yield* over(file(join(homedir(), '.claude/plans/a plan.md')))
        yield* over({ tool_name: 'NotebookEdit', tool_input: { notebook_path: '/r/a.ipynb' }, tool_response: {} })
        const told = events.flatMap((event) => (event._tag === 'CallEnded' ? [event.call] : []))
        assert.deepStrictEqual(told.slice(2), [
          { _tag: 'Edit', files: [{ path: '/r/a.ts' }], step: null },
          { _tag: 'Edit', files: [{ path: '/r/a.ipynb' }], step: ItemId.make('x') },
        ])
        assert.deepStrictEqual(
          calls.map((call) => call._tag === 'Command' && [call.line, call.output, call.step]),
          [
            ['make', 'one\ntwo', null],
            ['make', 'Exit code 1\nthree', 'x'],
          ],
        )
        const [first] = calls
        assert.approximately(first?._tag === 'Command' ? first.since : 0, before - 60_000, 2_000)
      }).pipe(Effect.scoped),
  )

  it.effect('asks before a command fills a file while Claude plans, whatever was allowed before', () =>
    Effect.gen(function* () {
      const decided = Effect.fnUntraced(function* (planning: boolean, command: string) {
        const { launcher, say, sent } = scripted()
        const session = yield* openSession(OPTIONS, launcher, null, [])
        yield* session.sendTurn('one', UNSET, [], [], planning)
        const [, callback_id] =
          /"PreToolUse":\[\{"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(
            JSON.stringify(sent[0]),
          ) ?? []
        const call = { tool_name: 'Bash', tool_use_id: 'a', cwd: '/', tool_input: { command } }
        const input = { hook_event_name: 'PreToolUse', ...call }
        say({ type: 'control_request', request_id: 'h', request: { subtype: 'hook_callback', callback_id, input } })
        yield* settle
        return /"permissionDecision":"(\w+)"/.exec(JSON.stringify(sent))?.[1]
      }, Effect.scoped)
      assert.strictEqual(yield* decided(true, 'echo x > a'), 'ask')
      assert.isUndefined(yield* decided(true, 'ls 2>&1'))
      assert.isUndefined(yield* decided(false, 'echo x > a'))
    }),
  )

  it.effect('refuses a command that the user said never to run, from the moment that they did', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const rule = {
        id: NeverRuleId.make('r'),
        projectId: null,
        command: 'pnpm format',
        instead: 'Format only the files you changed.',
      }
      let rules = [rule]
      const session = yield* openSession(
        { ...OPTIONS, permissionMode: 'bypassPermissions' as const },
        launcher,
        null,
        [],
        Effect.sync(() => rules),
      )
      const events = yield* listen(session)
      const [, callback_id] =
        /"PreToolUse":\[\{"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ??
        []
      const use = Effect.fnUntraced(function* (id: string, tool_name: string, more: object = {}) {
        const tool_input = { command: 'pnpm run format' }
        const input = { hook_event_name: 'PreToolUse', tool_name, tool_use_id: id, cwd: '/', tool_input, ...more }
        say({
          type: 'assistant',
          message: { id: 'm', content: [{ type: 'tool_use', id, name: tool_name, input: tool_input }] },
          parent_tool_use_id: null,
          session_id: 's',
          uuid: id,
        })
        say({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id, input } })
        yield* settle
        const answer = JSON.stringify(sent.at(-1))
        const content = [{ type: 'tool_result', tool_use_id: id, content: 'Blocked by hook', is_error: true }]
        say({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: 's', uuid: id })
        yield* settle
        const step = events.findLast((event) => event._tag === 'ItemUpdated')
        return { answer, item: step?._tag === 'ItemUpdated' ? step.item : null }
      })
      say(running)
      yield* settle
      const why = 'rule: never run “pnpm format”. Instead: Format only the files you changed. Nothing in this line ran.'
      for (const [id, tool] of [
        ['a', 'Bash'],
        ['b', 'Monitor'],
      ] as const) {
        const { answer, item } = yield* use(id, tool)
        assert.include(answer, '"permissionDecision":"deny"')
        assert.include(answer, `The user’s ${why}`)
        assert.strictEqual(item?.status, 'declined')
        assert.deepInclude(item?.content, { output: `Your ${why}` })
      }
      assert.include((yield* use('c', 'Bash', { agent_id: 'helper' })).answer, '"permissionDecision":"deny"')
      rules = []
      const { answer, item } = yield* use('d', 'Bash')
      assert.notInclude(answer, 'permissionDecision')
      assert.strictEqual(item?.status, 'failed')
      assert.isEmpty(events.filter(({ _tag }) => _tag === 'ApprovalRequested' || _tag === 'Notice'))
    }),
  )

  it.effect('waits with a command until it was looked at, and tells once it is over, however it ends', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const did: Array<string> = []
      const looked = yield* Deferred.make<void>()
      const session = yield* openSession(OPTIONS, launcher, null, [], undefined, (command) =>
        Effect.as(Deferred.await(looked), command === 'ls' ? null : Effect.sync(() => void did.push(command))),
      )
      const events = yield* listen(session)
      const hook = Effect.fnUntraced(function* (hook_event_name: string, id: string, command = 'ls', more = {}) {
        const [, callback_id] =
          new RegExp(
            `"${hook_event_name}":\\[\\{"matcher":"Bash\\|Monitor[^"]*","hookCallbackIds":\\["(\\w+)"\\]`,
          ).exec(JSON.stringify(sent[0])) ?? []
        assert.isDefined(callback_id)
        const input = {
          hook_event_name,
          tool_name: 'Bash',
          tool_use_id: id,
          cwd: '/',
          tool_input: { command },
          ...more,
        }
        const request_id = `${hook_event_name} ${id}`
        say({ type: 'control_request', request_id, request: { subtype: 'hook_callback', callback_id, input } })
        yield* settle
        return () => sent.some((line) => JSON.stringify(line).includes(`"request_id":"${request_id}"`))
      })
      say(running)
      yield* settle
      const isAnswered = yield* hook('PreToolUse', 'a', 'git reset --hard && false')
      assert.isFalse(isAnswered())
      yield* Deferred.succeed(looked, undefined)
      yield* settle
      assert.isTrue(isAnswered())
      yield* hook('PreToolUse', 'b', 'git clean -fd', { agent_id: 'helper' })
      yield* hook('PreToolUse', 'c', 'git restore .')
      yield* hook('PreToolUse', 'd')
      assert.deepStrictEqual(did, [])
      yield* hook('PostToolUseFailure', 'a')
      yield* hook('PostToolUse', 'b', 'git clean -fd', { agent_id: 'helper' })
      yield* hook('PostToolUse', 'd')
      yield* hook('PostToolUse', 'a')
      assert.deepStrictEqual(did, ['git reset --hard && false', 'git clean -fd'])
      // Refused by a rule or a hook of the user's own, which only the end of the turn tells for sure.
      yield* hook('PreToolUse', 'e', 'git reset --hard')
      const denial = { tool_name: 'Bash', tool_use_id: 'e', tool_input: { command: 'git reset --hard' } }
      say({ type: 'result', subtype: 'success', session_id: 's', permission_denials: [denial] })
      // Stopped in the middle.
      say(idle)
      yield* settle
      assert.strictEqual(events.at(-1)?._tag, 'TurnEnded')
      assert.deepStrictEqual(did.slice(2), ['git restore .'])
    }),
  )

  describe('with nobody there', () => {
    /** Claude with these options, and what it was asked for: modes, and rules other than those of its model. */
    const unwatched = Effect.fnUntraced(function* (
      given: { mode?: () => object; isStrange?: boolean; where?: () => string } = {},
    ) {
      const answers = {
        set_permission_mode: given.mode ?? (() => ({ mode: 'auto' })),
      }
      const claude = scripted(undefined, '', answers)
      const options = { ...OPTIONS, cwd: '/shop', permissionMode: 'bypassPermissions' as const }
      const where = Effect.sync(given.where ?? (() => '/shop'))
      const session = yield* openSession(
        ...([options, claude.launcher, null, [], undefined, undefined, given.isStrange, false, undefined] as const),
        where,
      )
      const events = yield* listen(session)
      const wants = () =>
        claude.sent.flatMap(({ request }) => {
          if (request?.subtype === 'set_permission_mode') return [request.mode]
          const settings = Object(request?.settings)
          if (request?.subtype !== 'apply_flag_settings' || !settings.permissions) return []
          const { allow, denyInsteadOfPrompting = false } = settings.permissions
          return [
            {
              denies: denyInsteadOfPrompting,
              edits: allow.includes(`Edit(/${Effect.runSync(where)}/**)`),
              judge: settings.autoMode,
            },
          ]
        })
      const [, commands] =
        /"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(claude.sent[0])) ?? []
      const [, connectors] =
        /"matcher":"mcp__[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(claude.sent[0])) ?? []
      /** What the hook says of a call: `deny`, `ask` or nothing. Claude then fails it. */
      const use = Effect.fnUntraced(function* (id: string, tool_name: string, tool_input: object) {
        const content = [{ type: 'tool_use', id, name: tool_name, input: tool_input }]
        claude.say({
          type: 'assistant',
          message: { id: 'm', content },
          parent_tool_use_id: null,
          session_id: 's',
          uuid: id,
        })
        const input = { hook_event_name: 'PreToolUse', tool_name, tool_use_id: id, cwd: '/shop', tool_input }
        const callback_id = tool_name === 'Bash' ? commands : connectors
        claude.say({
          type: 'control_request',
          request_id: id,
          request: { subtype: 'hook_callback', callback_id, input },
        })
        yield* Effect.promise(() => new Promise((done) => setTimeout(done, 50)))
        const answer = JSON.stringify(claude.sent.find(({ response }) => Object(response).request_id === id))
        return /"permissionDecision":"(\w+)"/.exec(answer)?.[1]
      })
      const fails = (id: string) => {
        const content = [{ type: 'tool_result', tool_use_id: id, content: 'No', is_error: true }]
        claude.say({
          type: 'user',
          message: { role: 'user', content },
          parent_tool_use_id: null,
          session_id: 's',
          uuid: id,
        })
      }
      const notices = () => events.flatMap((event) => (event._tag === 'Notice' ? [event.text] : []))
      const alone = (text: string) => session.sendTurn(text, UNSET, [], [], false, undefined, false, true)
      return { ...claude, alone, events, fails, notices, session, use, wants }
    })
    const DEFAULTS = { denies: false, edits: false, judge: null }

    it.effect('Claude judges for itself, until the user writes', () =>
      Effect.gen(function* () {
        const { alone, notices, session, wants } = yield* unwatched()
        yield* alone('one')
        const [mode, rules] = wants()
        assert.strictEqual(mode, 'auto')
        assert.deepInclude(rules, { denies: true, edits: false })
        assert.include(JSON.stringify(rules), '$defaults')
        // Again, as another model may have ended it.
        yield* alone('two')
        assert.deepStrictEqual(wants().slice(2), ['auto'])
        yield* session.sendTurn('three', UNSET, [])
        assert.deepStrictEqual(wants().slice(3), [DEFAULTS, 'bypassPermissions'])
        yield* alone('four')
        yield* session.sendTurn('five', UNSET, [], [], true)
        assert.deepStrictEqual(wants().slice(7), [DEFAULTS, 'plan'])
        assert.isEmpty(notices())
      }),
    )

    it.effect('it only edits, and a command asks, in a stranger’s code and where it has no auto mode', () =>
      Effect.gen(function* () {
        const cases = [{ isStrange: true }, { mode: () => ({ mode: 'default' }) }, { mode: () => ({}) }]
        for (const given of cases) {
          const { alone, notices, say, session, use, wants } = yield* unwatched(given)
          yield* alone('one')
          say(running)
          yield* alone('two')
          const edits = { denies: false, edits: true, judge: null }
          assert.deepStrictEqual(wants(), [...(given.isStrange ? [] : ['auto']), edits, 'default'])
          yield* settle
          assert.lengthOf(notices(), 1)
          assert.strictEqual(yield* use('a', 'Bash', { command: 'git push' }), 'ask')
          assert.strictEqual(yield* use('b', 'mcp__github__merge_pull_request', {}), 'ask')
          // A card for each look at a page would come again and again.
          assert.strictEqual(yield* use('c', 'mcp__claude-in-chrome__tabs_context_mcp', {}), 'deny')
          say(idle)
          yield* settle
          assert.deepStrictEqual(notices().slice(1), ['Held back: Chrome · tabs_context_mcp'])
          yield* session.sendTurn('three', UNSET, [])
          assert.deepStrictEqual(wants().slice(-2), [DEFAULTS, 'bypassPermissions'])
        }
      }),
    )

    it.effect('it is not sent on with more rights than it had, when they can’t be taken back', () =>
      Effect.gen(function* () {
        let refuses = false
        const { alone, session, wants } = yield* unwatched({
          mode: () => (refuses ? new Error('No') : { mode: 'auto' }),
        })
        yield* alone('one')
        refuses = true
        yield* Effect.flip(session.sendTurn('two', UNSET, []))
        refuses = false
        yield* session.sendTurn('two', UNSET, [])
        assert.strictEqual(wants().at(-1), 'bypassPermissions')
      }),
    )

    it.effect(
      'the folder is that of the chat, also once it moved while Claude goes on, or where Claude just went',
      () =>
        Effect.gen(function* () {
          let folder = '/shop'
          const { alone, say, use } = yield* unwatched({ where: () => folder })
          yield* alone('one')
          const held = Effect.fnUntraced(function* (id: string) {
            const all: Array<string> = []
            for (const name of ['shop', 'till', 'try-it'])
              if (yield* use(`${id}-${name}`, 'Bash', { command: `rm -rf /${name}/generated` })) all.push(name)
            return all
          })
          say(running)
          assert.deepStrictEqual(yield* held('a'), ['till', 'try-it'])
          folder = '/till'
          assert.deepStrictEqual(yield* held('b'), ['shop', 'try-it'])
          // The chat follows, but only a moment later.
          yield* use('enter', 'EnterWorktree', { name: 'try-it' })
          say({
            ...{ type: 'user', parent_tool_use_id: null, session_id: 's', uuid: 'entered' },
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'enter', content: 'Created' }] },
            tool_use_result: { worktreePath: '/try-it' },
          })
          assert.deepStrictEqual(yield* held('c'), ['shop', 'till'])
          say(idle)
          yield* settle
          folder = '/shop'
          assert.deepStrictEqual(yield* held('d'), ['till', 'try-it'])
        }),
    )

    it.effect('it edits only where the chat is by then', () =>
      Effect.gen(function* () {
        let folder = '/shop'
        const { alone, notices, wants } = yield* unwatched({ isStrange: true, where: () => folder })
        const edits = [{ denies: false, edits: true, judge: null }, 'default']
        folder = '/till'
        yield* alone('one')
        assert.deepStrictEqual(wants(), edits)
        folder = '/shop'
        yield* alone('two')
        assert.deepStrictEqual(wants().slice(2), edits)
        yield* settle
        assert.lengthOf(notices(), 1)
      }),
    )

    it.effect('what reaches others waits, and one line at the end says what', () =>
      Effect.gen(function* () {
        const { alone, events, fails, notices, say, session, use } = yield* unwatched()
        yield* alone('one')
        say(running)
        yield* settle
        for (const [id, command] of [
          ['a', 'git -C . push'],
          ['b', "bash -c 'git push'"],
          ['c', 'gh pr merge 5'],
          ['d', 'npm publish'],
          ['e', 'rm -rf /elsewhere/x && rm -rf ../../other/$HOME'],
        ] as const)
          assert.strictEqual(yield* use(id, 'Bash', { command }), 'deny', command)
        assert.strictEqual(yield* use('f', 'mcp__github__merge_pull_request', {}), 'deny')
        for (const [id, command] of [
          ['g', 'git stash push'],
          ['h', 'git commit -m "push later"'],
        ] as const)
          assert.isUndefined(yield* use(id, 'Bash', { command }))
        assert.isUndefined(yield* use('i', 'mcp__github__list_issues', {}))
        fails('a')
        // Claude's own judge refused this one, and says so at the end too.
        say(system('permission_denied', { tool_name: 'Bash', tool_use_id: 'g' }))
        fails('g')
        const denial = { tool_name: 'Bash', tool_use_id: 'g', tool_input: { command: 'git stash push' } }
        say({
          type: 'result',
          subtype: 'success',
          result: '',
          permission_denials: [denial],
          session_id: 's',
          uuid: 'r',
        })
        yield* settle
        const declined = events.flatMap((event) =>
          event._tag === 'ItemUpdated' && event.item.status === 'declined' ? [event.item.id] : [],
        )
        assert.deepStrictEqual(
          declined,
          ['a', 'g'].map((id) => ItemId.make(id)),
        )
        assert.isEmpty(notices())
        say(idle)
        yield* settle
        assert.deepStrictEqual(notices(), [
          'Held back: git -C . push; git push; gh pr merge 5; npm publish; rm -rf /elsewhere/x; github merge_pull_request; git stash push',
        ])
        assert.strictEqual(events.at(-1)?._tag, 'TurnEnded')
        // “push it”.
        yield* session.sendTurn('two', UNSET, [])
        assert.isUndefined(yield* use('j', 'Bash', { command: 'git push' }))
      }),
    )
  })

  it.effect('what a rule of the user’s refused doesn’t wait for them, nor the steps of a subagent', () =>
    Effect.gen(function* () {
      const never = Effect.succeed([{ id: NeverRuleId.make('n'), projectId: null, command: 'npm', instead: 'pnpm' }])
      const { launcher, say, sent } = scripted(undefined, '', { set_permission_mode: () => ({ mode: 'auto' }) })
      const session = yield* openSession(OPTIONS, launcher, null, [], never)
      const events = yield* listen(session)
      yield* session.sendTurn('one', UNSET, [], [], false, undefined, false, true)
      say(running)
      const [, callback_id] =
        /"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ?? []
      const calls = [
        { tool_name: 'Bash', tool_use_id: 'a', tool_input: { command: 'npm test' } },
        { tool_name: STEPS_CALL, tool_use_id: 'b', tool_input: {} },
      ]
      for (const call of calls) {
        const input = { hook_event_name: 'PreToolUse', cwd: '/shop', agent_id: 'helper', ...call }
        const request = { subtype: 'hook_callback', callback_id, input }
        say({ type: 'control_request', request_id: call.tool_use_id, request })
      }
      yield* settle
      say({ type: 'result', subtype: 'success', result: '', permission_denials: calls, session_id: 's', uuid: 'r' })
      say(idle)
      yield* settle
      assert.deepStrictEqual(events, [{ _tag: 'TurnStarted' }, { _tag: 'TurnEnded', failure: null }])
    }),
  )

  it.effect('says what an MCP server asked in vain, and doesn’t tell it that the user said no', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const ask = (request_id: string, message: string) => {
        const request = { subtype: 'elicitation', mcp_server_name: 'paint', message, mode: 'form' }
        say({ type: 'control_request', request_id, request })
      }
      say(running)
      yield* settle
      ask('a', 'Which\nsize?')
      yield* settle
      ask('b', 'x'.repeat(300))
      yield* settle
      const told = (asked: string) => `paint asked “${asked}”. Hearthside can’t show that, so it got no answer.`
      assert.deepStrictEqual(events, [
        { _tag: 'TurnStarted' },
        { _tag: 'Notice', text: told('Which size?') },
        { _tag: 'Notice', text: told(`${'x'.repeat(200)}…`) },
      ])
      assert.lengthOf(
        sent.filter((line) => JSON.stringify(line).includes('"action":"cancel"')),
        2,
      )
    }),
  )

  it.effect('says in which folder a command would run, as far as Claude told', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const session = yield* openSession(OPTIONS, launcher, null, [])
      const events = yield* listen(session)
      const [, callback_id] =
        /"PreToolUse":\[\{"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ??
        []
      const hook = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'a', cwd: '/r/docs' }
      const ask = (tool_use_id: string) => ({
        type: 'control_request',
        request_id: tool_use_id,
        request: {
          ...{ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' }, tool_use_id },
          decision_reason_type: 'other',
        },
      })
      say(running)
      say({ type: 'control_request', request_id: 'h', request: { subtype: 'hook_callback', callback_id, input: hook } })
      yield* settle
      say(ask('a'))
      say(ask('b'))
      yield* settle
      assert.deepStrictEqual(
        events.flatMap((event) => (event._tag === 'ApprovalRequested' ? [event.command] : [])),
        ['/r/docs', null].map((cwd) => ({ line: 'git status', cwd })),
      )
    }),
  )

  it.effect('says where a command began, if not in its folder', () =>
    Effect.gen(function* () {
      const { launcher, say, sent } = scripted()
      const events = yield* listen(yield* openSession(OPTIONS, launcher, null, []))
      const [, callback_id] =
        /"PreToolUse":\[\{"matcher":"Bash\|Monitor[^"]*","hookCallbackIds":\["(\w+)"\]/.exec(JSON.stringify(sent[0])) ??
        []
      say(running)
      for (const [id, cwd] of [
        ['a', '/r/docs'],
        ['b', '/'],
      ]) {
        const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, cwd }
        say({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id, input } })
        yield* settle
        const use = { type: 'tool_use', id, name: 'Bash', input: { command: 'make' } }
        say({ type: 'assistant', message: { id: `m${id}`, content: [use] }, parent_tool_use_id: null })
        const result = { type: 'tool_result', tool_use_id: id, content: 'made' }
        say({ type: 'user', message: { role: 'user', content: [result] }, parent_tool_use_id: null })
        yield* settle
      }
      assert.deepStrictEqual(
        events.flatMap((event) =>
          event._tag === 'ItemUpdated' && event.item.status === 'completed' && event.item.content._tag === 'Command'
            ? [event.item.content.cwd]
            : [],
        ),
        ['/r/docs', undefined],
      )
    }),
  )

  it.effect('goes on in another project with a copy, as Claude would go back to the worktree of the other', () =>
    Effect.gen(function* () {
      const { launcher } = scripted()
      let args: ReadonlyArray<string> = []
      const spying: typeof launcher = {
        ...launcher,
        spawn: (...given: ReadonlyArray<unknown>) => {
          args = Object(given[0]).args
          return launcher.spawn()
        },
      }
      const session = yield* openSession(OPTIONS, spying, 'old', [], undefined, undefined, false, true)
      assert.include(args, '--fork-session')
      assert.include(args.join(' ').replaceAll('=', ' '), '--resume old')
      assert.notStrictEqual(session.providerThreadId, 'old')
    }),
  )

  it.effect('says which subagent asks', () =>
    Effect.gen(function* () {
      const { launcher, say } = scripted()
      const events = yield* listen(yield* openSession(OPTIONS, launcher, null, []))
      const started = (task_id: string, description: string, more: object) =>
        say({ type: 'system', subtype: 'task_started', task_id, description, task_type: 'local_agent', ...more })
      const ask = (tool_use_id: string, agent_id?: string, tool_name = 'Bash', input: object = { command: 'ls' }) =>
        say({
          type: 'control_request',
          request_id: tool_use_id,
          request: { subtype: 'can_use_tool', tool_name, input, tool_use_id, agent_id },
        })
      say(running)
      started('one', 'Check the migrations', {})
      started('two', 'Read the schema', { parent_task_id: 'one' })
      started('shell', 'Wait', { task_type: 'local_bash' })
      yield* settle
      ask('a')
      ask('b', 'one')
      ask('c', 'two')
      ask('d', 'unknown')
      ask('e', 'shell')
      const questions = [
        { question: 'Which?', header: 'W', options: [{ label: 'A', description: '' }], multiSelect: false },
      ]
      ask('f', 'one', 'AskUserQuestion', { questions })
      yield* settle
      assert.deepStrictEqual(
        events.flatMap((event) => (event._tag === 'ApprovalRequested' ? [event.approval.by] : [])),
        [undefined, 'Check the migrations', 'Read the schema', undefined, undefined, 'Check the migrations'],
      )
    }),
  )

  it.effect('reads what a command prints every two seconds, also between turns, and goes on when that fails', () =>
    Effect.gen(function* () {
      let answer: object = { output: 'one\n', total_bytes: 4, truncated: false }
      const { launcher, say, sent } = scripted(undefined, '', { get_task_output: () => answer })
      const events = yield* listen(yield* openSession(OPTIONS, launcher, null, []))
      const reads = () => sent.filter(({ request }) => request?.subtype === 'get_task_output').length
      const later = Effect.andThen(TestClock.adjust('2 seconds'), settle)
      yield* later
      assert.strictEqual(reads(), 0)
      const tasks = [{ task_id: 'b', task_type: 'local_bash', description: 'pnpm dev' }]
      say(state('running'), system('background_tasks_changed', { tasks }), state('idle'))
      yield* settle
      yield* later
      answer = new Error('No such task')
      yield* later
      answer = { output: 'one\ntwo\n', total_bytes: 8, truncated: false }
      yield* later
      assert.strictEqual(reads(), 3)
      assert.deepStrictEqual(
        events.filter(({ _tag }) => _tag !== 'BackgroundChanged' && !_tag.startsWith('Turn')),
        [
          { _tag: 'TaskPrinted', printed: { id: 'b', line: 'one', at: 4_000 } },
          { _tag: 'TaskPrinted', printed: { id: 'b', line: 'two', at: 8_000 } },
        ],
      )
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

describe('a question to Claude on the side', () => {
  const earlier = [{ question: 'Why?', answer: 'Because.' }]
  const asking = Effect.fnUntraced(function* (answer: () => object, silent = '') {
    const claude = scripted(undefined, silent, { side_question: answer })
    const session = yield* openSession(OPTIONS, claude.launcher, null, [])
    const events = yield* listen(session)
    const asked = () => claude.sent.flatMap(({ request }) => (request?.subtype === 'side_question' ? [request] : []))
    return { ...claude, session, events, asked }
  })

  // It is missing from the SDK's types, so only this tells when an update takes it away.
  it.effect('is answered beside the turn, and knows the earlier ones', () =>
    Effect.gen(function* () {
      const { asked, events, say, session } = yield* asking(() => ({ response: 'Port 5173.', synthetic: false }))
      assert.strictEqual(yield* session.askSide('What is 48213?', earlier), 'Port 5173.')
      const history = [{ question: 'Why?', response: 'Because.' }]
      assert.deepStrictEqual(asked(), [{ subtype: 'side_question', question: 'What is 48213?', history }])
      say(running, init)
      yield* settle
      const before = events.length
      yield* session.askSide('And now?', [])
      // Or Claude may do what the turn is about instead of answering.
      assert.match(String(asked()[1]?.question), /^The request above is being handled .* Answer only this: And now\?$/)
      yield* settle
      assert.lengthOf(events, before)
    }),
  )

  it.effect('says why there is no answer', () =>
    Effect.gen(function* () {
      const why = Effect.fnUntraced(function* (answer: () => object) {
        const { session } = yield* asking(answer)
        return (yield* Effect.flip(session.askSide('What?', []))).message
      })
      // As Claude 2.1.358 says it.
      const tool =
        "(Side questions can't run tools. Claude tried to call Bash instead of answering directly. Try rephrasing or ask in the main conversation.)"
      assert.strictEqual(yield* why(() => ({ response: tool, synthetic: true })), 'Claude needs a tool to answer that.')
      const refused = { response: '(API error: 400 The model refused.)', synthetic: true }
      assert.strictEqual(yield* why(() => refused), 'API error: 400 The model refused.')
      assert.strictEqual(yield* why(() => ({ response: null })), 'Claude gave no answer.')
      assert.strictEqual(yield* why(() => new Error('Unknown request')), 'Unknown request')
    }),
  )

  it.effect('is given up after a minute, or when nobody waits for it, and the turn goes on', () =>
    Effect.gen(function* () {
      const { interrupts, say, sent, session } = yield* asking(() => ({}), 'side_question')
      say(running, init)
      const cancelled = () => sent.filter(({ type }) => type === 'control_cancel_request').length
      const late = yield* Effect.forkChild(Effect.flip(session.askSide('What?', [])), { startImmediately: true })
      yield* settle
      yield* TestClock.adjust('1 minute')
      assert.strictEqual((yield* Fiber.join(late)).message, 'Claude didn’t answer within a minute.')
      yield* settle
      assert.strictEqual(cancelled(), 1)
      const closed = yield* Effect.forkChild(session.askSide('What?', []), { startImmediately: true })
      yield* settle
      yield* Fiber.interrupt(closed)
      yield* settle
      assert.strictEqual(cancelled(), 2)
      assert.strictEqual(interrupts(), 0)
    }),
  )
})

describe('a draft of Claude', () => {
  const request = { instructions: 'Be short.', text: 'What changed?', settings: { ...UNSET, model: 'haiku' } }
  /** Answers the message with the result. */
  const answering = (result: object) => {
    const sent: Array<Line> = []
    const claude = fakeClaude((line, say) => {
      sent.push(line)
      if (line.type === 'user')
        return say(init, { type: 'result', duration_ms: 1, session_id: 's', uuid: 'u', ...result })
      const response = { account: { apiProvider: 'firstParty' }, models: [], settings_applied: true }
      say({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response } })
    })
    let args: ReadonlyArray<string> = []
    const launcher: Launcher = {
      ...claude.launcher,
      spawn: (options) => {
        args = options.args
        return claude.launcher.spawn()
      },
    }
    return { launcher, sent, args: () => args }
  }

  it.live('is asked for without tools, and is the result', () =>
    Effect.gen(function* () {
      const { args, launcher, sent } = answering({ subtype: 'success', is_error: false, result: 'Fix it' })
      assert.strictEqual(yield* writeDraft(OPTIONS, launcher, request), 'Fix it')
      const [message] = sent.filter(({ type }) => type === 'user')
      assert.include(JSON.stringify(message), 'What changed?')
      assert.include(JSON.stringify(sent), 'Be short.')
      // Or Claude has the text named too, by another request with all of it.
      assert.strictEqual(sent.find(({ request }) => request?.subtype === 'initialize')?.request?.title, 'Hearthside')

      for (const arg of ['--model=haiku', '--tools=', '--setting-sources=', '--permission-mode=dontAsk'])
        assert.include(args(), arg)
      assert.include(args(), '--no-session-persistence')
    }),
  )

  it.live('fails with the reason', () =>
    Effect.gen(function* () {
      const { launcher } = answering({ subtype: 'success', is_error: true, result: 'You’ve hit your limit' })
      const error = yield* Effect.flip(writeDraft(OPTIONS, launcher, request))
      assert.strictEqual(error.message, 'Claude did not write a draft. You’ve hit your limit')
    }),
  )
})
