import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Logger, Option, Queue, Result, Schema, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import { openSession, writeDraft } from '../src/backend/codex/CodexDriver.ts'
import { threadParams } from '../src/backend/codex/config.ts'
import { listModels } from '../src/backend/codex/models.ts'
import { readStatus } from '../src/backend/codex/signIn.ts'
import { listSkills, refusedSkills } from '../src/backend/codex/skills.ts'
import { itemId, translateNotification, translateRequest } from '../src/backend/codex/translate.ts'
import { readUsage, useReset } from '../src/backend/codex/usage.ts'
import type { ProviderEvent } from '../src/backend/Driver.ts'
import { missingFrom, ProviderError, type Session } from '../src/backend/Driver.ts'
import { makeLogger } from '../src/backend/log.ts'
import { askedIn } from '../src/backend/questions.ts'
import { signInNotice } from '../src/backend/SharedContext.ts'
import { summaryOf } from '../src/renderer/rows.ts'
import { ApprovalId, ItemId, QueuedId, UNSET } from '../src/shared/domain.ts'
import { MAX_KEPT } from '../src/shared/images.ts'
import { SUMMARISED } from '../src/shared/transcript.ts'
import { runTurn, scenario } from './scenario.ts'

const MCP = { docs: { command: 'docs' }, other: { command: 'other' } }
const PARAMS = threadParams(
  '/repo',
  { instructions: '', skillsDir: '/skills', memoryDir: '/memory', memoryIndex: '', mcpServers: {} },
  { config: MCP, needs: [] },
  'edit',
  [],
)
const FIXTURES = join(import.meta.dirname, 'fixtures')

/** Plays the Codex side of a recording, checking that the client sends the same messages in the same order. */
const replay = (file: string, alter: (log: string) => string = (log) => log) =>
  Effect.gen(function* () {
    const log = alter(readFileSync(join(FIXTURES, file), 'utf8'))
      .trimEnd()
      .split('\n')
    const incoming = yield* Queue.make<string, ProviderError>()
    let next = 0
    /** Requests that are newer than the recordings, which have the numbers of those after them. */
    let newer = 0
    const play = Effect.suspend(() => {
      const start = next
      while (log[next]?.startsWith('< ')) next++
      return Queue.offerAll(
        incoming,
        log.slice(start, next).map((line) => {
          const message = JSON.parse(line.slice(2))
          const isAnswer = message.id !== undefined && message.method === undefined
          return JSON.stringify(isAnswer ? { ...message, id: message.id + newer } : message)
        }),
      )
    })
    // The set-up parameters hold paths and instructions from the recording, so only the rest is compared in full.
    const essence = (line: string, ahead = 0) => {
      const message = JSON.parse(line)
      const { id, method } = message
      // Newer than the recordings.
      if (method === 'turn/start') delete message.params.collaborationMode
      if (method !== undefined && id !== undefined) message.id -= ahead
      return method === undefined || method.startsWith('turn/') ? message : { id: message.id, method }
    }
    return {
      send: (line) =>
        Effect.suspend(() => {
          const { id, method } = JSON.parse(line)
          if (method === 'thread/goal/get') {
            newer++
            return Effect.asVoid(Queue.offer(incoming, JSON.stringify({ id, error: { message: 'unknown method' } })))
          }
          assert.deepStrictEqual(essence(line, newer), essence((log[next++] ?? '> {}').slice(2)))
          return Effect.asVoid(play)
        }),
      lines: Stream.fromQueue(incoming),
      kill: Effect.void,
    } satisfies AppServer.Transport
  })

const summary = (events: ReadonlyArray<ProviderEvent>) =>
  events.flatMap((event) => {
    switch (event._tag) {
      case 'ItemDelta':
      case 'ContextUsed':
      case 'TokensUsed':
        return []
      case 'ItemUpdated': {
        const { content, status } = event.item
        const text = 'text' in content ? content.text : content._tag === 'Command' ? content.output : ''
        return [`${content._tag} ${status} ${text}`.trim()]
      }
      case 'TurnEnded':
        return [`TurnEnded ${event.failure?.reason ?? 'ok'}`]
      default:
        return [event._tag]
    }
  })

const approval = ['Command running', 'ApprovalRequested', 'ApprovalResolved']

for (const file of readdirSync(FIXTURES).filter((name) => /^codex-.*-turns/.test(name))) {
  describe(file, () => {
    it.effect('approve, decline, interrupt and fail', () =>
      Effect.gen(function* () {
        const session = yield* openSession(yield* AppServer.make(yield* replay(file)), PARAMS, null, [])
        const turns = yield* scenario(session)
        const asked = turns.accepted.flatMap((e) => (e._tag === 'ApprovalRequested' ? [e.approval] : []))
        const ran = turns.accepted.find((e) => e._tag === 'ItemUpdated' && e.item.content._tag === 'Command')
        assert.deepStrictEqual(
          asked.map((approval) => approval._tag === 'Action' && approval.item),
          [ran?._tag === 'ItemUpdated' && ran.item.id],
        )
        assert.deepStrictEqual(summary(turns.accepted), [
          'TurnStarted',
          ...approval,
          'CallEnded',
          'Command completed from-command',
          'FileChange running',
          'CallEnded',
          'FileChange completed',
          'AgentMessage running',
          'AgentMessage completed Reply to run and edit',
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.declined), [
          'TurnStarted',
          ...approval,
          'Command declined',
          'AgentMessage running',
          'AgentMessage completed Reply to run only',
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.interrupted), ['TurnStarted', 'AgentMessage running', 'TurnEnded ok'])
        const [context] = turns.declined.filter((event) => event._tag === 'ContextUsed')
        assert.deepStrictEqual(context?.context, { used: 2, size: 258_400 })
        assert.strictEqual(summary(turns.failed).at(-1), 'TurnEnded The model refused.')
      }),
    )

    it.effect('says once when some of it can’t be read, and logs what', () =>
      Effect.gen(function* () {
        const logged: Array<string> = []
        const logger = Logger.layer([makeLogger((text) => logged.push(text))])
        for (const [alter, what] of [
          [(log: string) => log, []],
          [
            (log: string) => log.replace(/"aggregatedOutput":"[^"]*"/g, '"aggregatedOutput":["secret"]'),
            ['item/completed commandExecution'],
          ],
          [
            (log: string) => log.replace(/("type":"agentMessage".*?)"text":/g, '$1"content":'),
            ['item/started agentMessage', 'item/completed agentMessage'],
          ],
          [
            (log: string) => log.replaceAll('"kind":{"type":"add"}', '"kind":{"type":"moved"}'),
            ['item/started fileChange', 'item/completed fileChange'],
          ],
        ] as const) {
          logged.length = 0
          const server = yield* AppServer.make(yield* replay(file, alter))
          const turns = yield* scenario(yield* openSession(server, PARAMS, null, [])).pipe(Effect.provide(logger))
          const notices = Object.values(turns)
            .flat()
            .filter(({ _tag }) => _tag === 'Notice')
          assert.deepStrictEqual(notices, what.length === 0 ? [] : [{ _tag: 'Notice', text: missingFrom('Codex') }])
          const version = /codex-(.*)-turns/.exec(file)?.[1]
          assert.sameMembers(
            logged,
            what.map((it) => `Warn Codex ${version} said something that can’t be read: ${it}`),
          )
        }
      }),
    )

    it.effect('resume', () =>
      Effect.gen(function* () {
        const server = yield* AppServer.make(yield* replay(file.replace('-turns', '-resume')))
        const session = yield* openSession(server, PARAMS, 'recorded-thread', [])
        const events = yield* runTurn(session, 'more', 'decline')
        assert.include(summary(events), 'AgentMessage completed Reply to more')
      }),
    )
  })
}

type Json = Record<string, unknown>

/** A Codex whose answers the test decides: a result, or a function of the request that returns one or an `Error`. */
const scripted = (answers: Record<string, unknown>) =>
  Effect.gen(function* () {
    const incoming = yield* Queue.make<string, ProviderError>()
    const sent: Array<{ id?: number | string; method?: string; params?: Json; result?: unknown; error?: unknown }> = []
    const push = (message: object) => Queue.offer(incoming, JSON.stringify(message))
    const crash = Queue.fail(incoming, new ProviderError({ message: 'Codex stopped.' }))
    const server = yield* AppServer.make({
      send: (line) =>
        Effect.suspend(() => {
          const message = JSON.parse(line)
          sent.push(message)
          if (!message.method || message.id === undefined) return Effect.void
          const answer = answers[message.method]
          const result = typeof answer === 'function' ? answer(message.params) : (answer ?? {})
          if (result === SILENCE) return Effect.void
          return Effect.asVoid(
            push(
              result instanceof Error
                ? { id: message.id, error: { message: result.message } }
                : { id: message.id, result },
            ),
          )
        }),
      lines: Stream.fromQueue(incoming),
      kill: Effect.asVoid(crash),
    })
    const requests = (method: string) => sent.filter((message) => message.method === method)
    const replies = () => sent.filter((message) => message.method === undefined)
    return { server, sent, push, crash, requests, replies }
  })
const SILENCE = Symbol('no answer')
const started = { method: 'turn/started', params: { threadId: 't', turn: { id: '1' } } }
const completed = { method: 'turn/completed', params: { threadId: 't', turn: { id: '1', status: 'completed' } } }

/** Collects a session's events as they come. */
const listen = Effect.fnUntraced(function* (session: Session) {
  const events: Array<ProviderEvent> = []
  yield* session.events.pipe(
    Stream.runForEach((event) => Effect.sync(() => events.push(event))),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  )
  return {
    events,
    cards: () => events.flatMap((event) => (event._tag === 'ApprovalRequested' ? [event.approval] : [])),
  }
})
/** Lets every fibre run until it has to wait. */
const settle = Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })

const signedIn = {
  'account/read': { account: null, requiresOpenaiAuth: false },
  'thread/start': { thread: { id: 't' }, model: 'preset' },
}

describe('Codex edge cases', () => {
  it.effect('explains a missing sign-in', () =>
    Effect.gen(function* () {
      const { server } = yield* scripted({ 'account/read': { account: null, requiresOpenaiAuth: true } })
      const error = yield* Effect.flip(openSession(server, PARAMS, null, []))
      assert.include(error.message, 'not signed in')
    }),
  )

  it.effect('says in plain words why it can’t ask for the account, and what is to be done', () => {
    const logged: Array<string> = []
    return Effect.gen(function* () {
      const asked = Effect.fnUntraced(function* (message: string) {
        const { server } = yield* scripted({ ...signedIn, 'account/read': new Error(message) })
        const { isSignedOut = false, message: said } = yield* Effect.flip(openSession(server, PARAMS, null, []))
        return { said, isSignedOut, status: yield* Effect.result(readStatus(server)) }
      })
      const offline = yield* asked('workspace routing discovery failed')
      assert.strictEqual(offline.said, 'OpenAI can’t be reached. Check your connection, then try again.')
      assert.isFalse(offline.isSignedOut)
      assert.strictEqual(offline.status._tag, 'Failure')
      for (const words of [
        'workspace routing discovery unauthorized (401)',
        'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
      ]) {
        const expired = yield* asked(words)
        assert.isTrue(expired.isSignedOut)
        assert.include(expired.said, 'not signed in')
        assert.deepStrictEqual(expired.status, Result.succeed({ _tag: 'SignedOut', command: null }))
        assert.include(logged.at(-1), words)
      }
      assert.strictEqual((yield* asked('something new')).said, 'Codex: something new')
    }).pipe(Effect.provide(Logger.layer([makeLogger((text) => logged.push(text))])))
  })

  it.effect('answers every request, even ones it does not know, and survives junk', () =>
    Effect.gen(function* () {
      const { server, sent, push } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, ['a notice'])
      yield* push({
        method: 'item/started',
        params: { threadId: 't', turnId: '1', item: { type: 'fromTheFuture', id: 'x' } },
      })
      yield* push({ id: 90, method: 'something/new', params: { threadId: 't' } })
      yield* push({ id: 91, method: 'something/new', params: { threadId: 'other' } })
      yield* push({ id: 92, method: 'item/tool/requestUserInput', params: { threadId: 't' } })
      yield* push({
        id: 'url',
        method: 'mcpServer/elicitation/request',
        params: { threadId: 't', mode: 'url', serverName: 's', message: 'm' },
      })
      yield* push({ method: 'turn/completed', params: { threadId: 't', turn: { id: '1', status: 'completed' } } })
      const events = yield* session.events.pipe(
        Stream.takeUntil((e) => e._tag === 'TurnEnded'),
        Stream.runCollect,
      )
      assert.deepStrictEqual(summary(events), ['Notice', 'Notice', 'Notice', 'Notice', 'TurnEnded ok'])
      yield* settle
      const replies = sent.filter((message) => !message.method)
      assert.sameMembers(
        replies.map((reply) => String(reply.id)),
        ['90', '91', '92', 'url'],
      )
      assert.deepInclude(replies, { id: 92, result: { answers: {} } })
    }),
  )

  it.effect('asks before an MCP tool runs', () =>
    Effect.gen(function* () {
      const { server, sent, push } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const params = {
        threadId: 't',
        mode: 'form',
        serverName: 'files',
        message: 'Run delete?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { table: 'users' } },
      }
      yield* push(started)
      yield* push({ id: 5, method: 'mcpServer/elicitation/request', params })
      const [, event] = yield* session.events.pipe(Stream.take(2), Stream.runCollect)
      if (event?._tag !== 'ApprovalRequested') return assert.fail(`got ${event?._tag}`)
      if (event.approval._tag !== 'Action') return assert.fail('not an action')
      assert.deepStrictEqual(event.approval.options, ['accept', 'decline'])
      assert.include(event.approval.detail, '"table": "users"')
      yield* session.respond(event.approval.id, 'accept')
      assert.deepStrictEqual(sent.at(-1), { id: 5, result: { action: 'accept', content: {}, _meta: null } })
    }),
  )

  it('shows a message to others as text, which only Claude can change', () => {
    const ask = (message: string, meta: object = {}) => {
      const tool_params = { channel_id: 'C042', message: 'It is\ngreen.' }
      const params = {
        ...{ threadId: 't', mode: 'form', serverName: 'slack', message },
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_params, ...meta },
      }
      const method = 'mcpServer/elicitation/request'
      const asked = translateRequest({ _tag: 'Request', id: 1, method, params, subagent: false }, new Map())
      return asked._tag === 'Ask' && asked.approval._tag === 'Action' ? asked.approval : assert.fail(asked._tag)
    }
    const question = 'Allow slack to run tool "slack_send_message"?'
    const about = `${question}\n\nchannel_id: C042`
    for (const approval of [ask(question), ask(question, { tool_name: 'slack_send_message' })]) {
      assert.strictEqual(approval.title, 'Send this Slack message?')
      assert.deepStrictEqual(approval.message, { about, text: 'It is\ngreen.' })
      assert.strictEqual(approval.detail, `${about}\n\nIt is\ngreen.`)
    }
    assert.isUndefined(ask('Allow slack to run tool "other"?').message)
  })

  it('allows an MCP tool for the session only where Codex can remember just that', () => {
    const ask = (meta: object) => {
      const params = {
        ...{ threadId: 't', mode: 'form', serverName: 'files', message: 'Run delete?' },
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: {}, ...meta },
      }
      const method = 'mcpServer/elicitation/request'
      const asked = translateRequest({ _tag: 'Request', id: 1, method, params, subagent: false }, new Map())
      if (asked._tag !== 'Ask' || asked.approval._tag !== 'Action') return assert.fail(asked._tag)
      return { ...asked.approval, answer: asked.answer }
    }
    for (const persist of ['session', ['session', 'always']]) {
      const { answer, covers, options } = ask({ persist })
      assert.deepStrictEqual(options, ['accept', 'acceptForSession', 'decline'])
      assert.strictEqual(covers, 'this tool of files, whatever it is given')
      const yes = { action: 'accept', content: {}, _meta: null }
      assert.deepStrictEqual(answer('accept'), { result: yes })
      assert.deepStrictEqual(answer('acceptForSession'), { result: { ...yes, _meta: { persist: 'session' } } })
      assert.deepStrictEqual(answer('decline'), { result: { action: 'decline', content: null, _meta: null } })
    }
    for (const meta of [{}, { persist: 'always' }, { persist: ['always'] }, { persist: null }, { persist: { a: 1 } }]) {
      const { covers, options } = ask(meta)
      assert.deepStrictEqual(options, ['accept', 'decline'])
      assert.isUndefined(covers)
    }
    // A server that asks something itself is not a tool.
    assert.deepStrictEqual(ask({ codex_approval_kind: 'other', persist: 'session' }).options, ['accept', 'decline'])
  })

  it('lets a rule of the project answer only for a command, and shows what else is asked', () => {
    const ask = (rest: object) => {
      const params = { threadId: 't', turnId: '1', itemId: 'c', command: 'npm test', cwd: '/repo', ...rest }
      const method = 'item/commandExecution/requestApproval'
      const asked = translateRequest({ _tag: 'Request', id: 1, method, params, subagent: false }, new Map())
      if (asked._tag !== 'Ask' || asked.approval._tag !== 'Action') return assert.fail(asked._tag)
      const { covers, detail, item, options, title } = asked.approval
      return { title, detail, covers, item, options: [...options], rule: asked.command?.line }
    }
    const plain: ReturnType<typeof ask> = {
      title: 'Run this command?',
      detail: 'npm test\n\nin /repo',
      covers: 'exactly this command, in this folder',
      item: itemId('1', 'c'),
      options: ['accept', 'acceptForSession', 'decline'],
      rule: 'npm test',
    }
    const nothing = { network: { enabled: null }, fileSystem: { read: [], write: null } }
    for (const rest of [
      {},
      { kind: 'command', additionalPermissions: null, availableDecisions: ['accept', { odd: {} }, 'cancel'] },
      { additionalPermissions: {} },
      { additionalPermissions: nothing },
    ])
      assert.deepStrictEqual(ask(rest), plain)

    // These have no such button.
    const only = { covers: undefined, options: ['accept' as const, 'decline' as const], rule: undefined }
    assert.deepStrictEqual(ask({ kind: 'writeStdin' }), {
      ...{ ...plain, ...only },
      title: 'Type into a running terminal?',
      item: undefined,
    })
    assert.deepStrictEqual(ask({ kind: 'new' }), { ...plain, ...only, title: 'Allow this?' })
    const more = (additionalPermissions: unknown) => ask({ additionalPermissions })
    const write = { path: { type: 'path', path: '/etc' }, access: 'write' }
    assert.deepStrictEqual(
      more({ network: { enabled: true }, fileSystem: { read: ['/a'], write: ['/etc'], entries: [write] } }),
      { ...plain, ...only, detail: `${plain.detail}\n\nAlso allows: network, reading /a, writing to /etc` },
    )
    for (const odd of [{ camera: true }, { fileSystem: { entries: [{ ...write, access: 'deny' }] } }, 'all'])
      assert.deepStrictEqual(more(odd), {
        ...{ ...plain, ...only },
        detail: `${plain.detail}\n\nAlso allows: ${JSON.stringify(odd)}`,
      })
    assert.deepInclude(ask({ command: null }), {
      detail: 'Codex didn’t say which command.\n\nin /repo',
      rule: undefined,
    })
  })

  it('tells what Codex says that something is for as its words, in one short line', () => {
    const says = (method: string, reason: unknown, rest: object = {}) => {
      const params = { threadId: 't', turnId: '1', itemId: 'c', command: 'x', cwd: '/repo', reason, ...rest }
      const asked = translateRequest({ _tag: 'Request', id: 1, method, params, subagent: false }, new Map())
      if (asked._tag !== 'Ask' || asked.approval._tag !== 'Action') return assert.fail(asked._tag)
      assert.isNull(asked.approval.reason)
      return asked.approval.says
    }
    const command = 'item/commandExecution/requestApproval'
    const long = `Always\n\nallowed ${'x'.repeat(200)}`
    const short = `Codex: Always allowed ${'x'.repeat(185)}…`
    assert.strictEqual(says(command, long), short)
    assert.strictEqual(says(command, long, { kind: 'writeStdin' }), short)
    assert.strictEqual(says(command, long, { networkApprovalContext: { host: 'a.b', protocol: 'https' } }), short)
    assert.strictEqual(says('item/fileChange/requestApproval', long), short)
    for (const nothing of [null, ' ']) assert.isUndefined(says(command, nothing))
  })

  it('takes only what has nothing to fill in for a question of yes or no', () => {
    const ask = (mode: string, requestedSchema: unknown) => {
      const params = { threadId: 't', serverName: 's', message: 'Which project?', mode, requestedSchema }
      const request = {
        _tag: 'Request',
        id: 1,
        method: 'mcpServer/elicitation/request',
        params,
        subagent: false,
      } as const
      return translateRequest(request, new Map())._tag
    }
    for (const mode of ['form', 'openai/form', 'openaiForm']) {
      assert.strictEqual(ask(mode, { type: 'object', properties: {} }), 'Ask')
      for (const odd of [undefined, 'x', { fields: ['key'] }, { properties: { key: {} } }])
        assert.strictEqual(ask(mode, odd), 'Refuse')
    }
    assert.strictEqual(ask('new', { properties: {} }), 'Refuse')
  })

  it.effect('fails events and pending requests when Codex dies', () =>
    Effect.gen(function* () {
      const { crash, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      yield* crash
      const error = yield* Effect.flip(Stream.runDrain(session.events))
      assert.strictEqual(error.message, 'Codex stopped.')
      assert.strictEqual((yield* Effect.flip(session.sendTurn('hi', UNSET, []))).message, 'Codex stopped.')
    }),
  )

  for (const decision of ['accept', 'decline'] as const)
    it.effect(`sends "${decision}" for every kind of request`, () =>
      Effect.gen(function* () {
        const { push, replies, server } = yield* scripted(signedIn)
        const session = yield* openSession(server, PARAMS, null, [])
        const { cards } = yield* listen(session)
        const ids = { threadId: 't', turnId: '1', itemId: 'patch' }
        const changes = [
          { path: '/etc/hosts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' },
          { path: 'x', kind: { type: 'update', move_path: 'y' }, diff: '@@ -1 +1 @@\n-c\n+d\n\n\nMoved to: y' },
        ]
        yield* push(started)
        yield* push({
          method: 'item/started',
          params: { ...ids, item: { type: 'fileChange', id: 'patch', status: 'inProgress', changes } },
        })
        yield* push({ id: 1, method: 'item/fileChange/requestApproval', params: { ...ids, grantRoot: '/etc' } })
        yield* push({
          id: 2,
          method: 'item/commandExecution/requestApproval',
          params: { ...ids, command: "/bin/zsh -lc 'rm -rf build'", cwd: '/elsewhere' },
        })
        yield* push({
          id: 3,
          method: 'mcpServer/elicitation/request',
          params: {
            ...{ threadId: 't', mode: 'form', serverName: 's', message: 'm', _meta: 'odd' },
            requestedSchema: { type: 'object', properties: {} },
          },
        })
        // Not a shell that is known, so it says which.
        yield* push({
          id: 5,
          method: 'item/commandExecution/requestApproval',
          params: { ...ids, command: "/repo/bash -lc 'git status'" },
        })
        // The command itself may be running by then.
        yield* push({
          id: 4,
          method: 'item/commandExecution/requestApproval',
          params: { ...ids, command: 'curl x', networkApprovalContext: { host: 'x' } },
        })
        yield* settle
        assert.deepStrictEqual(
          cards().map((card) => card._tag === 'Action' && [askedIn(card), card.item]),
          [
            [
              'update /etc/hosts\nupdate x\n\nAllows writing to /etc\n\nupdate /etc/hosts\n@@ -1 +1 @@\n-a\n+b\n\nupdate x\n@@ -1 +1 @@\n-c\n+d\n\n\nMoved to: y',
              '1/patch',
            ],
            ['rm -rf build\n\nin /elsewhere', '1/patch'],
            ['m', undefined],
            ["/repo/bash -lc 'git status'", '1/patch'],
            ['x', undefined],
          ],
        )
        for (const { id } of cards()) yield* session.respond(id, decision)
        assert.deepStrictEqual(replies(), [
          { id: 1, result: { decision } },
          { id: 2, result: { decision } },
          { id: 3, result: { action: decision, content: decision === 'accept' ? {} : null, _meta: null } },
          { id: 5, result: { decision } },
          { id: 4, result: { decision } },
        ])
      }),
    )

  it.effect('says nothing in the chat about what nobody misses there', () => {
    const logged: Array<string> = []
    return Effect.gen(function* () {
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const say = (method: string, rest: object) => push({ method, params: { threadId: 't', turnId: '1', ...rest } })
      const item = (type: string) => say('item/completed', { item: { type, id: 'x' } })
      for (const type of ['fromTheFuture', 'fromTheFuture', 'userMessage', 'subAgentActivity']) yield* item(type)
      yield* say('thread/tokenUsage/updated', { tokenUsage: {} })
      yield* say('some/new/thing', {})
      // It comes again when it is done.
      yield* say('item/started', { item: { type: 'webSearch' } })
      yield* say('error', { error: { message: 'x' }, willRetry: false })
      yield* settle
      assert.deepStrictEqual(events, [])
      yield* say('turn/plan/updated', { plan: 'x' })
      yield* say('item/agentMessage/delta', {})
      yield* settle
      assert.deepStrictEqual(events, [{ _tag: 'Notice', text: missingFrom('Codex') }])
      assert.deepStrictEqual(
        logged.map((line) => line.replace(/.*: /, '')),
        [
          'item/completed fromTheFuture',
          'thread/tokenUsage/updated',
          'item/started webSearch',
          'turn/plan/updated',
          'item/agentMessage/delta',
        ],
      )
    }).pipe(Effect.provide(Logger.layer([makeLogger((text) => logged.push(text))])))
  })

  it.effect('says once that another model answers', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const reroute = (toModel: string) =>
        push({
          method: 'model/rerouted',
          params: { threadId: 't', turnId: '1', fromModel: 'sol', toModel, reason: 'highRiskCyberActivity' },
        })
      for (const model of ['luna', 'luna', 'terra']) yield* reroute(model)
      yield* settle
      assert.deepStrictEqual(
        events,
        ['luna', 'terra'].map((model) => ({ _tag: 'Notice', text: `Codex answers with ${model}, not sol.` })),
      )
    }),
  )

  it.effect('logs each warning of Codex once, without paths or names', () => {
    const logged: Array<string> = []
    return Effect.gen(function* () {
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const warning = { threadId: 't', message: 'Model metadata for `fake` not found.' }
      yield* push({ method: 'warning', params: warning })
      yield* push({ method: 'warning', params: warning })
      yield* push({
        method: 'warning',
        params: { threadId: null, message: 'Too many skills in /work/secret/a b, see it' },
      })
      yield* push({ method: 'configWarning', params: { summary: 'Odd key', details: 'secret', path: '/secret' } })
      yield* push({ method: 'deprecationNotice', params: { summary: 'Old key', details: null } })
      yield* push({ method: 'warning', params: null })
      yield* settle
      assert.deepStrictEqual(events, [])
      assert.deepStrictEqual(logged, [
        'Warn Codex warns: Model metadata for …',
        'Warn Codex warns: Too many skills in …',
        'Warn Codex warns: Odd key',
        'Warn Codex warns: Old key',
      ])
    }).pipe(Effect.provide(Logger.layer([makeLogger((text) => logged.push(text))])))
  })

  it.effect('holds a Stop back until Codex can take it', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      yield* listen(session)
      yield* session.sendTurn('hi', UNSET, [])
      yield* session.interrupt
      assert.lengthOf(requests('turn/interrupt'), 0)
      yield* push(started)
      yield* settle
      assert.deepStrictEqual(
        requests('turn/interrupt').map((request) => request.params),
        [{ threadId: 't', turnId: '1' }],
      )
      // The next turn must not inherit it.
      yield* push(completed)
      yield* settle
      yield* session.sendTurn('again', UNSET, [])
      yield* push(started)
      yield* settle
      assert.lengthOf(requests('turn/interrupt'), 1)
    }),
  )

  it.effect('has Stop end what the turn began, also of its subagents, before the turn is over', () =>
    Effect.gen(function* () {
      const item = (threadId: string, id: string, status: string, turnId = threadId === 't' ? '1' : '9') => ({
        method: status === 'inProgress' ? 'item/started' : 'item/completed',
        params: { threadId, turnId, item: { type: 'commandExecution', id, command: id, status } },
      })
      const interrupted = {
        method: 'turn/completed',
        params: { threadId: 't', turn: { id: '1', status: 'interrupted' } },
      }
      const terminal = (itemId: string) => ({ itemId, processId: `p-${itemId}`, command: itemId })
      const ended = (requests: (method: string) => ReadonlyArray<{ params?: Json }>) =>
        requests('thread/backgroundTerminals/terminate').map(({ params }) => params?.processId)
      const setUp = Effect.fnUntraced(function* (answers: Record<string, unknown>) {
        const codex = yield* scripted({
          ...signedIn,
          'thread/read': { thread: { parentThreadId: 't' } },
          'thread/backgroundTerminals/terminate': { terminated: true },
          ...answers,
        })
        const session = yield* openSession(codex.server, PARAMS, null, [])
        const { events } = yield* listen(session)
        yield* session.sendTurn('hi', UNSET, [])
        yield* codex.push(started)
        return { ...codex, session, events }
      })

      const { events, push, requests, session } = yield* setUp({
        'thread/backgroundTerminals/list': ({ threadId }: { threadId: string }) => ({
          data: threadId === 't' ? [terminal('server'), terminal('slow')] : [terminal('deep')],
        }),
      })
      yield* push(item('t', 'server', 'inProgress'))
      yield* push(completed)
      yield* settle
      yield* session.sendTurn('go on', UNSET, [])
      yield* push(started)
      yield* push(item('t', 'slow', 'inProgress'))
      yield* push({ method: 'turn/started', params: { threadId: 'child', turn: { id: '9' } } })
      yield* push(item('child', 'deep', 'inProgress'))
      yield* settle
      yield* TestClock.adjust('5 seconds')
      yield* settle
      yield* session.interrupt
      yield* push(interrupted)
      yield* settle
      assert.deepStrictEqual(
        requests('turn/interrupt').map(({ params }) => params),
        [
          { threadId: 't', turnId: '1' },
          { threadId: 'child', turnId: '9' },
        ],
      )
      // Not the server of an earlier turn.
      assert.sameMembers(ended(requests), ['p-slow', 'p-deep'])
      assert.deepStrictEqual(events.at(-1), { _tag: 'TurnEnded', failure: null, goesOn: [itemId('1', 'server')] })
      yield* push(item('t', 'slow', 'failed'))
      yield* settle
      assert.deepStrictEqual(summary(events.slice(-1)), ['Command interrupted'])

      // Codex can finish just before it hears of the Stop, and tells nothing of it.
      const late = yield* setUp({ 'thread/backgroundTerminals/list': { data: [terminal('slow')] } })
      yield* late.push(item('t', 'slow', 'inProgress'))
      yield* settle
      yield* late.session.interrupt
      yield* late.push(completed)
      yield* settle
      assert.deepStrictEqual(ended(late.requests), ['p-slow'])

      const { itemId: _, ...unnamed } = terminal('slow')
      for (const list of [new Error('unknown method'), { data: [unnamed] }]) {
        const older = yield* setUp({ 'thread/backgroundTerminals/list': list })
        yield* older.push(item('t', 'slow', 'inProgress'))
        yield* settle
        yield* older.session.interrupt
        yield* older.push(interrupted)
        yield* settle
        assert.lengthOf(ended(older.requests), 0)
        // It still runs, so nobody may say that it was stopped.
        assert.deepStrictEqual(older.events.at(-1), {
          _tag: 'TurnEnded',
          failure: null,
          goesOn: [itemId('1', 'slow')],
        })
      }
    }),
  )

  it.effect('has Stop end a subagent too that Codex tells of only after the turn', () =>
    Effect.gen(function* () {
      const { push, requests, sent, server } = yield* scripted({
        ...signedIn,
        'thread/read': SILENCE,
        'thread/backgroundTerminals/list': { data: [{ itemId: 'c', processId: 'p', command: 'make' }] },
        'thread/backgroundTerminals/terminate': { terminated: true },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      yield* session.sendTurn('hi', UNSET, [])
      yield* push(started)
      yield* push({ method: 'turn/started', params: { threadId: 'child', turn: { id: '9' } } })
      yield* settle
      yield* session.interrupt
      yield* push({ method: 'turn/completed', params: { threadId: 't', turn: { id: '1', status: 'interrupted' } } })
      yield* settle
      assert.strictEqual(summary(events).at(-1), 'TurnEnded ok')
      const { id } = sent.find(({ method }) => method === 'thread/read') ?? assert.fail()
      yield* push({ id, result: { thread: { parentThreadId: 't' } } })
      yield* settle
      assert.deepStrictEqual(requests('turn/interrupt').at(-1)?.params, { threadId: 'child', turnId: '9' })
      assert.deepStrictEqual(
        requests('thread/backgroundTerminals/terminate').map(({ params }) => params),
        [{ threadId: 'child', processId: 'p' }],
      )
    }),
  )

  it.effect('says so when a subagent goes on after Stop, but not when it was only just done', () =>
    Effect.gen(function* () {
      const child = (method: string, rest: object) => ({
        method,
        params: { threadId: 'child', turnId: '9', ...rest },
      })
      const over = child('turn/completed', { turn: { id: '9', status: 'completed' } })
      const command = { type: 'commandExecution', id: 'c', command: 'make', status: 'inProgress' }
      for (const [after, notices] of [
        [[], 1],
        // A command of it goes on.
        [[over], 1],
        [[over, child('item/completed', { item: { ...command, status: 'completed' } })], 0],
      ] as const) {
        const { push, server } = yield* scripted({
          ...signedIn,
          'thread/read': { thread: { parentThreadId: 't' } },
          'thread/backgroundTerminals/list': new Error('unknown method'),
          'turn/interrupt': ({ threadId }: { threadId: string }) => (threadId === 't' ? {} : new Error('no')),
        })
        const session = yield* openSession(server, PARAMS, null, [])
        const { events } = yield* listen(session)
        yield* session.sendTurn('hi', UNSET, [])
        yield* push(started)
        const activity = { type: 'subAgentActivity', id: 'x', agentThreadId: 'child', agentPath: '/root/count_words' }
        yield* push({ method: 'item/started', params: { threadId: 't', turnId: '1', item: activity } })
        yield* push(child('turn/started', { turn: { id: '9' } }))
        yield* push(child('item/started', { item: command }))
        yield* settle
        yield* session.interrupt
        yield* push({ method: 'turn/completed', params: { threadId: 't', turn: { id: '1', status: 'interrupted' } } })
        yield* settle
        yield* Effect.forEach(after, push)
        yield* settle
        yield* TestClock.adjust('10 seconds')
        yield* settle
        const text = 'Codex didn’t stop its subagent “count words”. It may still be working.'
        assert.deepStrictEqual(
          events.flatMap((event) => (event._tag === 'Notice' ? [event.text] : [])),
          Array.from({ length: notices }, () => text),
        )
      }
    }),
  )
  it.effect('stops one subagent and its command, while the others and the turn go on', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted({
        ...signedIn,
        'thread/read': { thread: { parentThreadId: 't' } },
        'turn/interrupt': {},
        'thread/backgroundTerminals/list': { data: [{ itemId: 'c', processId: 'p', command: 'make' }] },
        'thread/backgroundTerminals/terminate': { terminated: true },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const of = (threadId: string, method: string, rest: object) =>
        push({ method, params: { threadId, turnId: `${threadId}-1`, ...rest } })
      const last = () => {
        const [item] = events.flatMap((it) => (it._tag === 'ItemUpdated' ? [it.item] : [])).slice(-1)
        return item?.content._tag === 'Subagent' ? { status: item.status, ...item.content } : assert.fail()
      }
      yield* session.sendTurn('hi', { ...UNSET, model: 'large' }, [])
      yield* push(started)
      for (const [id, model] of [
        ['same', 'large'],
        ['other', 'small'],
      ] as const) {
        const item = {
          type: 'subAgentActivity',
          id,
          kind: 'started',
          agentThreadId: id,
          agentPath: `/root/${id}`,
          model,
        }
        yield* of('t', 'item/started', { item })
        yield* of(id, 'turn/started', { turn: { id: `${id}-1` } })
        yield* settle
        assert.strictEqual(last().model, id === 'same' ? undefined : 'small')
        assert.strictEqual(last().task, id)
      }
      const command = { type: 'commandExecution', id: 'c', command: 'make', status: 'inProgress' }
      yield* of('other', 'item/started', { item: command })
      yield* settle
      yield* session.stopTask('other')
      assert.deepStrictEqual(
        requests('turn/interrupt').map(({ params }) => params),
        [{ threadId: 'other', turnId: 'other-1' }],
      )
      assert.deepStrictEqual(requests('thread/backgroundTerminals/terminate')[0]?.params, {
        threadId: 'other',
        processId: 'p',
      })
      yield* of('other', 'turn/completed', { turn: { id: 'other-1', status: 'interrupted' } })
      yield* settle
      const { task, ...stopped } = last()
      assert.isUndefined(task)
      assert.deepInclude(stopped, { status: 'interrupted', steps: ['make'], result: '', model: 'small' })
      // The turn waits for the one that goes on, and only for that.
      yield* push(completed)
      yield* settle
      assert.notInclude(summary(events), 'TurnEnded ok')
      yield* of('same', 'turn/completed', { turn: { id: 'same-1', status: 'completed' } })
      yield* settle
      assert.strictEqual(summary(events).at(-1), 'TurnEnded ok')
    }),
  )

  it.effect('gives its own advice about a sign-in only for the MCP servers it knows', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted({
        ...signedIn,
        'config/read': { config: { mcp_servers: { both: {} } } },
      })
      const { docs = {} } = PARAMS.config.mcp_servers
      const config = { ...PARAMS.config, mcp_servers: { docs, both: docs } }
      const session = yield* openSession(server, { ...PARAMS, config }, null, [])
      const { events } = yield* listen(session)
      const adviceOf = (name: string) => `The ${name} MCP server is not logged in. Run \`codex mcp login ${name}\`.`
      // The last is Codex's own, which nobody added.
      for (const name of ['docs', 'theirs', 'both', 'codex_apps'])
        yield* push({
          method: 'mcpServer/startupStatus/updated',
          params: { threadId: 't', name, status: 'failed', error: adviceOf(name) },
        })
      yield* settle
      assert.deepStrictEqual(events, [
        { _tag: 'Notice', text: signInNotice('docs') },
        { _tag: 'Notice', text: `MCP server "theirs" failed to start. ${adviceOf('theirs')}` },
        { _tag: 'Notice', text: `MCP server "both" failed to start. ${adviceOf('both')}` },
      ])
    }),
  )

  it.effect('ends with a login that no longer works, as the process would keep it, but not for local models', () =>
    Effect.gen(function* () {
      const failed = (codexErrorInfo: string) => ({
        method: 'turn/completed',
        params: {
          threadId: 't',
          turn: { id: '1', status: 'failed', error: { message: 'Sign in again.', codexErrorInfo } },
        },
      })
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const ended = yield* Effect.forkChild(Effect.flip(Stream.runDrain(session.events)), { startImmediately: true })
      yield* push(started)
      yield* push(failed('badRequest'))
      yield* settle
      assert.isUndefined(ended.pollUnsafe())
      yield* push(failed('unauthorized'))
      const error = yield* Fiber.join(ended)
      assert.deepEqual([error.message, error.isSignedOut], ['Sign in again.', true])

      const local = yield* scripted(signedIn)
      const config = { ...PARAMS.config, model_provider: 'ollama' }
      const { events } = yield* listen(
        yield* openSession(local.server, { ...PARAMS, config } as typeof PARAMS, null, []),
      )
      yield* local.push(failed('unauthorized'))
      yield* settle
      assert.deepStrictEqual(events, [{ _tag: 'TurnEnded', failure: { reason: 'Sign in again.' } }])
    }),
  )

  it.effect('kills a Codex that ignores Stop', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted({ ...signedIn, 'turn/interrupt': () => SILENCE })
      const session = yield* openSession(server, PARAMS, null, [])
      const ended = yield* Effect.forkChild(Effect.flip(Stream.runDrain(session.events)))
      yield* push(started)
      yield* settle
      const stop = yield* Effect.forkChild(session.interrupt)
      yield* settle
      yield* TestClock.adjust('6 seconds')
      yield* Fiber.join(stop)
      assert.strictEqual((yield* Fiber.join(ended)).message, 'Codex stopped.')
    }),
  )

  it.effect('kills a Codex that never starts the turn it should stop', () =>
    Effect.gen(function* () {
      const { server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const ended = yield* Effect.forkChild(Effect.flip(Stream.runDrain(session.events)))
      yield* session.sendTurn('hi', UNSET, [])
      yield* session.interrupt
      yield* settle
      yield* TestClock.adjust('6 seconds')
      assert.strictEqual((yield* Fiber.join(ended)).message, 'Codex stopped.')
    }),
  )

  it.effect('asks for subagents, and declines what is left when the turn ends', () =>
    Effect.gen(function* () {
      const parents: Record<string, string> = { grandchild: 'child', child: 't' }
      const { push, replies, server } = yield* scripted({
        ...signedIn,
        'thread/read': ({ threadId }: { threadId: string }) => ({
          thread: { parentThreadId: parents[threadId] ?? null },
        }),
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { cards, events } = yield* listen(session)
      const request = (id: number, threadId: string) =>
        push({ id, method: 'item/fileChange/requestApproval', params: { threadId, turnId: '9', itemId: 'p' } })
      const change = { path: '/repo/a', kind: { type: 'add' }, diff: '' }
      yield* push(started)
      yield* push({
        method: 'item/started',
        params: {
          threadId: 'grandchild',
          turnId: '9',
          item: { type: 'fileChange', id: 'p', status: 'inProgress', changes: [change] },
        },
      })
      yield* request(1, 'grandchild')
      yield* request(2, 'child')
      yield* request(3, 'nobody')
      yield* push({ method: 'turn/completed', params: { threadId: 'child', turn: { id: '9', status: 'completed' } } })
      yield* settle
      assert.deepStrictEqual(
        cards().map((card) => [card.id, card._tag === 'Action' && askedIn(card)]),
        [
          ['1', 'add /repo/a\n\n(empty)'],
          ['2', 'add /repo/a\n\n(empty)'],
        ],
      )
      assert.notInclude(summary(events), 'TurnEnded ok')
      assert.notInclude(summary(events), 'FileChange running')
      yield* session.respond(ApprovalId.make('1'), 'accept')
      yield* push(completed)
      yield* settle
      yield* request(4, 'child')
      yield* settle
      const [refused, ...rest] = replies()
      assert.deepInclude(refused, { id: 3 })
      assert.deepStrictEqual(rest, [
        { id: 1, result: { decision: 'accept' } },
        { id: 2, result: { decision: 'decline' } },
        { id: 4, result: { decision: 'decline' } },
      ])
      assert.strictEqual(summary(events).at(-1), 'Notice')
    }),
  )

  it.effect('sends the chosen model with the turn, and nothing the user did not choose', () =>
    Effect.gen(function* () {
      const { crash, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      yield* session.sendTurn('one', UNSET, [])
      yield* session.sendTurn('two', { model: 'sol', effort: 'max', speed: 'priority', ultracode: null }, ['before'])
      const [one, two] = requests('turn/start').map(({ params }) => params)
      assert.hasAllKeys(one, ['threadId', 'input'])
      assert.deepStrictEqual(
        ((two?.input ?? []) as ReadonlyArray<Json>).map(({ text }) => text),
        ['before', 'two'],
      )
      assert.deepInclude(two, { model: 'sol', effort: 'max', serviceTier: 'priority' })
      yield* crash
    }),
  )

  it.effect('sends Ultracode as the effort that it is for Codex, also while planning, and takes it back', () =>
    Effect.gen(function* () {
      const { crash, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const settings = { ...UNSET, model: 'sol', effort: 'low' }
      yield* session.sendTurn('one', { ...settings, ultracode: true }, [])
      yield* session.sendTurn('two', { ...settings, ultracode: true }, [], [], true)
      yield* session.sendTurn('three', { ...settings, ultracode: false }, [])
      const efforts = requests('turn/start').map(({ params }) => {
        const { settings } = (params?.collaborationMode ?? {}) as { settings?: Json }
        return [params?.effort, settings?.reasoning_effort]
      })
      assert.deepStrictEqual(efforts, [
        ['ultra', undefined],
        ['ultra', 'ultra'],
        ['low', 'low'],
      ])
      yield* crash
    }),
  )

  it.effect('asks for what the model thinks, unless the user chose or it may be refused', () =>
    Effect.gen(function* () {
      const plan = { account: { type: 'chatgpt' }, requiresOpenaiAuth: true }
      const summaryWith = Effect.fnUntraced(function* (own: unknown, account: object = plan, rest: object = {}) {
        const { requests, server } = yield* scripted({ ...signedIn, 'config/read': own, 'account/read': account })
        const params = { ...PARAMS, ...rest }
        yield* openSession(server, params, null, [])
        const asked = requests('thread/start')[0]?.params?.config as Json
        assert.deepInclude(asked, params.config)
        return asked.model_reasoning_summary
      })
      const unset = { config: { model_reasoning_summary: null } }
      assert.strictEqual(yield* summaryWith(unset), 'auto')
      assert.strictEqual(yield* summaryWith({ config: {} }), 'auto')
      assert.isUndefined(yield* summaryWith({ config: { model_reasoning_summary: 'none' } }))
      assert.isUndefined(yield* summaryWith(new Error('unknown method')))
      assert.isUndefined(yield* summaryWith(unset, { ...plan, account: { type: 'apiKey' } }))
      // Another service, set in the user's own config.
      assert.isUndefined(yield* summaryWith(unset, { ...plan, requiresOpenaiAuth: false }))
      // A draft, and a local model.
      assert.isUndefined(yield* summaryWith(unset, plan, { ephemeral: true }))
      const config = { ...PARAMS.config, model_provider: 'local' }
      assert.isUndefined(yield* summaryWith(unset, plan, { config }))
    }),
  )

  it.effect('plans when asked to, and stops planning, with the model and effort of the user', () =>
    Effect.gen(function* () {
      const { crash, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      yield* session.sendTurn('one', UNSET, [], [], true)
      yield* session.sendTurn('two', { ...UNSET, model: 'sol', effort: 'high' }, [])
      const mode = (mode: string, model: string, reasoning_effort: string | null) => ({
        mode,
        settings: { model, reasoning_effort, developer_instructions: null },
      })
      assert.deepStrictEqual(
        requests('turn/start').map(({ params }) => params?.collaborationMode),
        [mode('plan', 'preset', null), mode('default', 'sol', 'high')],
      )
      yield* crash
    }),
  )

  it.effect('asks the user, and passes on the answers or that there are none', () =>
    Effect.gen(function* () {
      const { push, replies, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { cards } = yield* listen(session)
      const option = { label: '2026', description: 'Now' }
      const questions = [
        { id: 'year', header: 'Year', question: 'Which year?', isOther: true, isSecret: false, options: [option] },
        { id: 'key', header: 'Key', question: 'Which key?', isOther: false, isSecret: true, options: null },
      ]
      yield* push(started)
      for (const id of [1, 2])
        yield* push({
          id,
          method: 'item/tool/requestUserInput',
          params: { threadId: 't', turnId: '1', itemId: 'i', questions },
        })
      yield* settle
      assert.deepStrictEqual(cards()[0], {
        _tag: 'Questions',
        id: ApprovalId.make('1'),
        questions: [
          { id: 'year', text: 'Which year?', options: [option], many: false, open: true, secret: false },
          { id: 'key', text: 'Which key?', options: [], many: false, open: true, secret: true },
        ],
      })
      yield* session.respond(ApprovalId.make('1'), { year: ['2026'], key: ['k'] })
      yield* session.respond(ApprovalId.make('2'), 'decline')
      assert.deepStrictEqual(replies(), [
        { id: 1, result: { answers: { year: { answers: ['2026'] }, key: { answers: ['k'] } } } },
        { id: 2, result: { answers: {} } },
      ])
    }),
  )

  it.effect('shows what subagents do as one item each, until the turn ends', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted({ ...signedIn, 'thread/read': { thread: { parentThreadId: 't' } } })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const of = (threadId: string, method: string, rest: object) =>
        push({ method, params: { threadId, turnId: `${threadId}-1`, ...rest } })
      const item = (item: object) => ({ item })
      const command = { type: 'commandExecution', id: 'c', command: 'wc -w a.md', status: 'inProgress' }
      yield* session.sendTurn('hi', UNSET, [])
      yield* push(started)
      yield* of(
        't',
        'item/started',
        item({
          type: 'subAgentActivity',
          id: 'x',
          kind: 'started',
          agentThreadId: 'one',
          agentPath: '/root/count_words',
        }),
      )
      yield* of('one', 'turn/started', { turn: { id: 'one-1' } })
      yield* of('one', 'item/started', item(command))
      yield* of('one', 'item/completed', item({ ...command, status: 'completed' }))
      yield* of('one', 'item/completed', item({ type: 'agentMessage', id: 'm', text: '2 words' }))
      yield* of('one', 'turn/completed', { turn: { id: 'one-1', status: 'completed' } })
      yield* settle
      const shown = () => events.flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item] : []))
      const subagent = {
        _tag: 'Subagent' as const,
        name: 'count words',
        prompt: '',
        steps: ['wc -w a.md'],
        result: '2 words',
      }
      assert.deepStrictEqual(shown().at(-1), { id: ItemId.make('one'), status: 'completed', content: subagent })
      const calls = () => events.flatMap((event) => (event._tag === 'CallEnded' ? [event.call] : []))
      assert.deepStrictEqual(
        calls().map((call) => call._tag === 'Command' && [call.line, call.output, call.step]),
        [['wc -w a.md', '', null]],
      )
      const slack = { type: 'mcpToolCall', id: 's', server: 'slack', tool: 'slack_send_message' }
      const input = { channel_id: 'C', message: 'Hi' }
      yield* of(
        'one',
        'item/completed',
        item({ ...slack, status: 'failed', arguments: input, error: { message: 'no' } }),
      )
      const result = { content: [{ type: 'text', text: 'ok' }] }
      yield* of('one', 'item/completed', item({ ...slack, status: 'completed', arguments: input, result }))
      yield* settle
      assert.deepStrictEqual(calls().slice(1), [{ _tag: 'Tool', tool: 'slack_send_message', input, output: 'ok' }])
      const changes = [
        { path: '/r/a', kind: { type: 'add' }, diff: 'x\nMoved to: b' },
        { path: '/r/b', kind: { type: 'delete' }, diff: '' },
        { path: '/r/c', kind: { type: 'update', move_path: '/r/d' }, diff: '@@ -1 +1 @@\n-c\n+d\n\n\nMoved to: /r/d' },
      ]
      yield* of('one', 'item/completed', item({ type: 'fileChange', id: 'f', status: 'failed', changes }))
      yield* of('one', 'item/completed', item({ type: 'fileChange', id: 'f', status: 'completed', changes }))
      yield* settle
      const files = [
        { path: '/r/a' },
        { path: '/r/b', deleted: true as const },
        { path: '/r/c', deleted: true as const },
        { path: '/r/d' },
      ]
      assert.deepStrictEqual(calls().slice(2), [{ _tag: 'Edit', files, step: null }])

      // More work for it later, which didn't take as long as it was idle.
      const again = Date.now()
      yield* of('one', 'turn/started', { turn: { id: 'one-2' } })
      yield* settle
      const { since, ...rest } = { since: 0, ...shown().at(-1)?.content }
      assert.isAtLeast(since, again)
      assert.deepStrictEqual(rest, { ...subagent, task: 'one' })
      yield* of('one', 'turn/completed', { turn: { id: 'one-2', status: 'completed' } })
      yield* settle
      assert.deepStrictEqual(shown().at(-1)?.content, subagent)

      // The other way to start one.
      const spawn = {
        type: 'collabAgentToolCall',
        id: 'y',
        tool: 'spawnAgent',
        receiverThreadIds: ['two'],
        prompt: 'List',
      }
      yield* of('t', 'item/completed', item(spawn))
      yield* of('two', 'turn/completed', { turn: { id: 'two-1', status: 'interrupted' } })
      yield* settle
      assert.deepInclude(shown().at(-1), { id: ItemId.make('two'), status: 'interrupted' })
      yield* push(completed)
      yield* settle
      const before = events.length
      yield* of('one', 'turn/started', { turn: { id: 'one-3' } })
      yield* settle
      assert.lengthOf(events, before)

      // Codex can go on by itself.
      yield* push(started)
      yield* of('three', 'turn/started', { turn: { id: 'three-1' } })
      yield* of('three', 'item/completed', item({ type: 'agentMessage', id: 'm', text: 'Done' }))
      yield* of('three', 'turn/completed', { turn: { id: 'three-1', status: 'completed' } })
      yield* settle
      const { content, id, status } = shown().at(-1) ?? assert.fail()
      assert.deepStrictEqual(
        [id, status, content._tag === 'Subagent' && content.result],
        ['three', 'completed', 'Done'],
      )
    }),
  )

  it.effect('introduces a session once, before its first message', () =>
    Effect.gen(function* () {
      const { crash, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [], ['intro'])
      yield* session.sendTurn('one', UNSET, ['before'])
      yield* session.sendTurn('two', UNSET, [])
      assert.deepStrictEqual(
        requests('turn/start').map(({ params }) =>
          ((params?.input ?? []) as ReadonlyArray<Json>).map(({ text }) => text),
        ),
        [['intro', 'before', 'one'], ['two']],
      )
      yield* crash
    }),
  )

  it.effect('introduces a session again once Codex made it shorter, but not for a subagent', () =>
    Effect.gen(function* () {
      const { crash, push, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [], ['intro'])
      yield* listen(session)
      const shortened = (threadId: string) =>
        Effect.andThen(
          push({
            method: 'item/completed',
            params: { threadId, turnId: '1', item: { type: 'contextCompaction', id: 'c' } },
          }),
          settle,
        )
      yield* session.sendTurn('one', UNSET, [])
      yield* shortened('child')
      yield* session.sendTurn('two', UNSET, [])
      yield* shortened('t')
      yield* session.sendTurn('three', UNSET, [])
      yield* session.sendTurn('four', UNSET, [])
      yield* crash
      assert.deepStrictEqual(
        requests('turn/start').map(({ params }) =>
          ((params?.input ?? []) as ReadonlyArray<Json>).map(({ text }) => text),
        ),
        [['intro', 'one'], ['two'], ['intro', 'three'], ['four']],
      )
    }),
  )

  it.effect('says which skills Codex takes out of a message that only mentions $skill', () =>
    Effect.gen(function* () {
      const deploy = { name: 'deploy', description: '', path: '/skills/deploy/SKILL.md', enabled: true }
      const twin = { ...deploy, name: 'twin' }
      const skills = [deploy, { ...deploy, name: 'pdf:pdf' }, { ...deploy, name: 'off', enabled: false }, twin, twin]
      const { crash, requests, server } = yield* scripted({ ...signedIn, 'skills/list': { data: [{ skills }] } })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const said = Effect.fnUntraced(function* (message: string) {
        const before = events.length
        yield* session.sendTurn(message, UNSET, [])
        yield* settle
        const input = (requests('turn/start').at(-1)?.params?.input ?? []) as ReadonlyArray<Json>
        assert.strictEqual(input.at(-1)?.text, message.replace(/^\//, '$'))
        return events.slice(before).map((event) => (event._tag === 'Notice' ? event.text : event._tag))
      })
      assert.deepStrictEqual(yield* said('Why does this fail?\n```sh\necho $deploy.sh "$deploy"\n```'), [
        'Codex also gets the skill deploy, because your message has $deploy.',
      ])
      assert.deepStrictEqual(yield* said('$pdf:pdf, then $deploy'), [
        'Codex also gets the skills deploy and pdf:pdf, because your message has $deploy and $pdf:pdf.',
      ])
      const { length } = requests('skills/list')
      assert.deepStrictEqual(yield* said(`$5 for \${deploy}`), [])
      assert.lengthOf(requests('skills/list'), length)
      for (const none of ['cd $HOME', '$deploy-all $deployed $Deploy', '$off', '$twin', '/deploy now'])
        assert.deepStrictEqual(yield* said(none), [])
      yield* crash
    }),
  )

  it.effect('takes a skill out of /skill, but leaves anything else that starts with a slash', () =>
    Effect.gen(function* () {
      const pdf = { name: 'pdf:pdf', description: 'Reads PDFs', path: '/skills/pdf/SKILL.md', enabled: true }
      const skills = [pdf, { ...pdf, name: 'off', enabled: false }]
      const { crash, requests, server } = yield* scripted({ ...signedIn, 'skills/list': { data: [{ skills }] } })
      const session = yield* openSession(server, PARAMS, null, [])
      yield* session.sendTurn('/pdf:pdf read a.pdf', UNSET, ['before'])
      yield* session.sendTurn('/off now', UNSET, [])
      yield* session.sendTurn('what is /pdf:pdf', UNSET, [])
      const text = (text: string) => ({ type: 'text', text, text_elements: [] })
      assert.deepStrictEqual(
        requests('turn/start').map(({ params }) => params?.input),
        [
          [text('before'), { type: 'skill', name: 'pdf:pdf', path: pdf.path }, text('$pdf:pdf read a.pdf')],
          [text('/off now')],
          [text('what is /pdf:pdf')],
        ],
      )
      assert.strictEqual(requests('skills/list').length, 2)
      yield* crash
    }),
  )

  it.effect('says why Codex can’t use a skill, of those that are shared or the project’s', () =>
    Effect.gen(function* () {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'skills-')))
      const before = process.env.HOME
      process.env.HOME = join(dir, 'home')
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.env.HOME = before
          rmSync(dir, { recursive: true })
        }),
      )
      const skill = (folder: string, description = 'Does it') => {
        mkdirSync(join(dir, folder), { recursive: true })
        writeFileSync(join(dir, folder, 'SKILL.md'), `---\ndescription: ${description}\nallowed-tools: *\n---\n`)
        return join(dir, folder, 'SKILL.md')
      }
      const reason = 'invalid YAML: found a star at line 2 column 16'
      const refused = [
        skill('home/.agents/skills/star'),
        skill('elsewhere/linked'),
        // Settings says this of one.
        skill('home/.agents/skills/bare', ''),
        skill('repo/.agents/skills/ours', ''),
        skill('home/.claude/skills/claudes'),
        skill('home/.codex/skills/.system/theirs'),
      ]
      symlinkSync(join(dir, 'elsewhere/linked'), join(dir, 'home/.agents/skills/mine'))
      mkdirSync(join(dir, 'repo/.git'))
      const errors = refused.map((path) => ({ path, message: `${reason}, while scanning an alias` }))
      const cwd = join(dir, 'repo')
      const { crash, server } = yield* scripted({
        ...signedIn,
        'skills/list': { data: [{ skills: [], errors: [...errors, 'odd'] }] },
      })
      const why = (name: string) => `Codex can’t use the skill ${name}. It says of its header: ${reason}.`
      assert.sameMembers(yield* refusedSkills(server, cwd, false), ['star', 'mine', 'ours'].map(why))
      const session = yield* openSession(server, { ...PARAMS, cwd }, null, [])
      const { events } = yield* listen(session)
      for (const text of ['/star now', '/bare', '/claudes', '/tmp/a.log', '/other'])
        yield* session.sendTurn(text, UNSET, [])
      yield* settle
      assert.deepStrictEqual(
        events,
        ['star', 'bare', 'claudes'].map((name) => ({
          _tag: 'Notice',
          text: `${why(name)} So /${name} was sent as plain text.`,
        })),
      )
      yield* crash
    }),
  )

  describe('/compact', () => {
    const skill = { name: 'compact', description: '', path: '/s', enabled: true }
    const open = Effect.fnUntraced(function* (resume: string | null, skills: ReadonlyArray<object> = []) {
      const codex = yield* scripted({
        ...signedIn,
        'thread/resume': signedIn['thread/start'],
        'skills/list': { data: [{ skills }] },
      })
      const session = yield* openSession(codex.server, PARAMS, resume, [], ['intro'])
      return { ...codex, session, ...(yield* listen(session)) }
    })
    const textsOf = (params: Json | undefined) => ((params?.input ?? []) as ReadonlyArray<Json>).map(({ text }) => text)

    it.effect('has Codex shorten the chat, with what it had yet to hear', () =>
      Effect.gen(function* () {
        const { crash, events, push, requests, session } = yield* open('old')
        yield* session.sendTurn('/compact ', UNSET, ['missed'])
        assert.deepStrictEqual(
          requests('thread/inject_items').map(({ params }) => params),
          [
            {
              threadId: 't',
              items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'missed' }] }],
            },
          ],
        )
        assert.deepStrictEqual(
          requests('thread/compact/start').map(({ params }) => params),
          [{ threadId: 't' }],
        )
        yield* push(started)
        yield* push(completed)
        yield* settle
        assert.deepStrictEqual(summary(events), ['TurnStarted', 'TurnEnded ok'])
        yield* session.sendTurn('go on', UNSET, [])
        assert.deepStrictEqual(
          requests('turn/start').map(({ params }) => textsOf(params)),
          [['intro', 'go on']],
        )
        yield* crash
      }),
    )

    it.effect('takes images along, as a failed message or a hand-over may have left some', () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), 'hearthside-test-'))
        yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(dir, { recursive: true })))
        const image = join(dir, 'a.png')
        writeFileSync(image, 'picture')
        const { crash, requests, session } = yield* open(null)
        yield* session.sendTurn('/compact', UNSET, ['missed'], [image, join(dir, 'gone.png')])
        const url = `data:image/png;base64,${Buffer.from('picture').toString('base64')}`
        const content = [
          { type: 'input_text', text: 'missed' },
          { type: 'input_image', image_url: url },
        ]
        assert.deepStrictEqual(
          requests('thread/inject_items').map(({ params }) => params?.items),
          [[{ type: 'message', role: 'user', content }]],
        )
        assert.lengthOf(requests('thread/compact/start'), 1)
        yield* crash
      }),
    )

    it.effect('says so in a chat that has nothing yet, and when it comes with more', () =>
      Effect.gen(function* () {
        const { crash, events, requests, session } = yield* open(null)
        yield* session.sendTurn('/compact', UNSET, [])
        yield* settle
        assert.deepStrictEqual(events, [
          { _tag: 'Notice', text: 'There is nothing to shorten yet.' },
          { _tag: 'TurnEnded', failure: null },
        ])
        const more = yield* Effect.flip(session.sendTurn('/compact keep the plan', UNSET, []))
        assert.include(more.message, 'by itself')
        assert.lengthOf(requests('thread/compact/start'), 0)
        assert.lengthOf(requests('turn/start'), 0)
        yield* crash
      }),
    )

    it.effect('is left to a skill of that name, and never joins a turn as text', () =>
      Effect.gen(function* () {
        const { crash, push, requests, session } = yield* open('old', [skill])
        yield* session.sendTurn('/compact it', UNSET, [])
        yield* session.sendTurn('/compacted.md is odd', UNSET, [])
        assert.lengthOf(requests('thread/compact/start'), 0)
        assert.deepStrictEqual(
          requests('turn/start').map(({ params }) => textsOf(params).at(-1)),
          ['$compact it', '/compacted.md is odd'],
        )
        yield* push(started)
        yield* settle
        for (const own of ['/compact', '/clear']) yield* Effect.flip(session.steer(QueuedId.make('a'), own, []))
        assert.lengthOf(requests('turn/steer'), 0)
        yield* crash
      }),
    )
  })

  it.effect('says so when it can’t look a skill up, but not for a path', () =>
    Effect.gen(function* () {
      const { crash, requests, server } = yield* scripted({ ...signedIn, 'skills/list': { data: 'odd' } })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      yield* session.sendTurn('/deploy now', UNSET, [])
      yield* session.sendTurn('/tmp/a.log is odd', UNSET, [])
      yield* settle
      const text = 'The skills could not be read, so /deploy was sent as plain text.'
      assert.deepStrictEqual(events, [{ _tag: 'Notice', text }])
      assert.lengthOf(requests('turn/start'), 2)
      yield* crash
    }),
  )

  it.effect('leaves out what it can’t read of a list, and keeps the rest', () => {
    const logged: Array<string> = []
    return Effect.gen(function* () {
      const skill = { name: 'pdf', description: null, path: '/p', enabled: true }
      const { server } = yield* scripted({
        ...signedIn,
        'skills/list': { data: [{ skills: [{ name: 'odd' }, skill] }] },
        'model/list': { data: [{ model: 1 }, { model: 'sol', displayName: 'Sol', serviceTiers: null }] },
        'config/read': { config: {} },
      })
      assert.deepStrictEqual(yield* listSkills(server, '/', false), [{ ...skill, description: '' }])
      const { models } = yield* listModels(server, '/')
      assert.deepStrictEqual(models, [
        {
          ...{ id: 'sol', name: 'Sol', efforts: [], defaultEffort: null },
          ...{ speeds: [], defaultSpeed: 'default', ultracode: false },
        },
      ])
      assert.deepStrictEqual(logged, [
        'Warn left out 1 of the skills of Codex, which can’t be read',
        'Warn left out 1 of the models of Codex, which can’t be read',
      ])
    }).pipe(Effect.provide(Logger.layer([makeLogger((text) => logged.push(text))])))
  })

  it.effect('needs to know of an account only whether there is one', () =>
    Effect.gen(function* () {
      const account = { email: 'me@example.com', workspaceName: null, planType: { name: 'new' } }
      const { server } = yield* scripted({ ...signedIn, 'account/read': { account, requiresOpenaiAuth: true } })
      yield* openSession(server, PARAMS, null, [])
      assert.deepStrictEqual(yield* readStatus(server), { _tag: 'SignedIn', as: 'me@example.com' })
      const { server: odd } = yield* scripted({ 'account/read': { account, requiresOpenaiAuth: 'maybe' } })
      assert.include((yield* Effect.flip(openSession(odd, PARAMS, null, []))).message, 'can’t read')
    }),
  )

  it.effect('tells the limits of the plan, and of single models', () =>
    Effect.gen(function* () {
      const window = (usedPercent: number, windowDurationMins: number) => ({ usedPercent, windowDurationMins })
      const own = { limitName: null, primary: window(26, 300), secondary: { ...window(40, 10_080), resetsAt: 9 } }
      const spark = { limitName: 'Spark', primary: window(5, 1440), secondary: null }
      const limits = { rateLimits: own, rateLimitsByLimitId: { codex: own, spark } }
      const { server } = yield* scripted({ 'account/rateLimits/read': limits })
      assert.deepStrictEqual(yield* readUsage(server), {
        limits: [
          { period: '5 hours', model: null, percent: 26, resetsAt: null },
          { period: 'Week', model: null, percent: 40, resetsAt: 9000 },
          { period: '1 day', model: 'Spark', percent: 5, resetsAt: null },
        ],
        allowed: null,
      })
      for (const said of [true, false, null]) {
        const { server } = yield* scripted({ 'account/rateLimits/read': { ...limits, ordinaryUsageAllowed: said } })
        assert.strictEqual((yield* readUsage(server)).allowed, said)
      }
    }),
  )

  it.effect('tells of saved resets, first the one that ends first, and uses one', () =>
    Effect.gen(function* () {
      const limits = { rateLimits: { primary: { usedPercent: 100 } } }
      const credit = (id: string, expiresAt: number | null, rest: object = {}) => ({
        ...{ id, resetType: 'codexRateLimits', status: 'available', grantedAt: 1, title: null, description: null },
        ...{ expiresAt, ...rest },
      })
      const spent = credit('spent', 1, { status: 'redeemed' })
      const credits = [
        credit('never', null),
        credit('late', 9),
        credit('soon', 5),
        spent,
        credit('odd', 1, { resetType: 'x' }),
      ]
      for (const [saved, resets] of [
        [
          { availableCount: 3, credits },
          { count: 3, first: { id: 'soon', until: 5000 } },
        ],
        [
          { availableCount: 2, credits: null },
          { count: 2, first: null },
        ],
        [{ availableCount: 0, credits: [] }, undefined],
        [null, undefined],
      ] as const) {
        const { server } = yield* scripted({ 'account/rateLimits/read': { ...limits, rateLimitResetCredits: saved } })
        assert.deepStrictEqual((yield* readUsage(server)).resets, resets)
      }
      const consume = 'account/rateLimitResetCredit/consume'
      const { requests, server } = yield* scripted({ [consume]: { outcome: 'alreadyRedeemed' } })
      assert.strictEqual(yield* useReset(server, { key: 'k', creditId: 'soon' }), 'alreadyRedeemed')
      yield* useReset(server, { key: 'k', creditId: null })
      assert.deepStrictEqual(
        requests(consume).map(({ params }) => params),
        [{ idempotencyKey: 'k', creditId: 'soon' }, { idempotencyKey: 'k' }],
      )
      const { server: newer } = yield* scripted({ [consume]: { outcome: 'later' } })
      assert.include((yield* Effect.flip(useReset(newer, { key: 'k', creditId: null }))).message, 'can’t read')
    }),
  )

  it.effect('stops the turn of a closed session, as the process may live on for others', () =>
    Effect.gen(function* () {
      for (const stage of ['accepted', 'running', 'asking'] as const) {
        const { push, replies, requests, server } = yield* scripted(signedIn)
        const scope = yield* Scope.make()
        const session = yield* Scope.provide(openSession(server, PARAMS, null, []), scope)
        const events = yield* Scope.provide(listen(session), scope)
        yield* session.sendTurn('hi', UNSET, [])
        const params = { threadId: 't', turnId: '1', itemId: 'c', command: 'ls', cwd: '/' }
        if (stage !== 'accepted') yield* push(started)
        if (stage === 'asking') yield* push({ id: 7, method: 'item/commandExecution/requestApproval', params })
        yield* settle
        assert.strictEqual(events.cards().length, stage === 'asking' ? 1 : 0)
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
        yield* settle
        if (stage === 'accepted') yield* push(started)
        yield* Fiber.join(closing)
        assert.strictEqual(requests('turn/interrupt').length, 1, stage)
        assert.strictEqual(replies().length, stage === 'asking' ? 1 : 0)
      }
    }),
  )

  it.effect('is needed while Codex has a command in the background, or does not say', () =>
    Effect.gen(function* () {
      let answer: unknown = { data: [], nextCursor: null }
      const { requests, server } = yield* scripted({ ...signedIn, 'thread/backgroundTerminals/list': () => answer })
      const session = yield* openSession(server, PARAMS, null, [])
      assert.isFalse(yield* session.isNeeded)
      answer = { data: [{ processId: '7', command: "/bin/zsh -lc 'pnpm dev'" }], nextCursor: null }
      assert.isTrue(yield* session.isNeeded)
      const changes = yield* Effect.forkChild(Stream.runHead(session.events))
      yield* settle
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(Option.getOrNull(yield* Fiber.join(changes)), {
        _tag: 'BackgroundChanged',
        tasks: [{ id: '7', name: 'pnpm dev' }],
      })
      yield* session.stopTask('7')
      assert.deepStrictEqual(requests('thread/backgroundTerminals/terminate')[0]?.params, {
        threadId: 't',
        processId: '7',
      })
      answer = new Error('unknown method')
      assert.isTrue(yield* session.isNeeded)
    }),
  )

  it.effect('tells what was left running, not what the turn waits for', () =>
    Effect.gen(function* () {
      let data: ReadonlyArray<object> = []
      const { push, server } = yield* scripted({
        ...signedIn,
        'thread/backgroundTerminals/list': () => ({ data }),
        'thread/backgroundTerminals/terminate': { terminated: true },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const told = () => events.flatMap((it) => (it._tag === 'BackgroundChanged' ? [it.tasks.map(({ id }) => id)] : []))
      const step = (method: string, id: string) =>
        push({
          method,
          params: {
            threadId: 't',
            turnId: '1',
            item: { type: 'commandExecution', id, command: id, status: 'inProgress' },
          },
        })
      const look = Effect.andThen(TestClock.adjust('5 seconds'), settle)
      yield* push(started)
      yield* step('item/started', 'dev')
      yield* step('item/started', 'test')
      yield* settle
      const [dev, test, unnamed] = [
        { itemId: 'dev', processId: 'dev', command: 'pnpm dev' },
        { itemId: 'test', processId: 'test', command: 'pnpm test' },
        { processId: 'unnamed', command: 'make' },
      ]
      data = [dev, test]
      yield* look
      assert.deepStrictEqual(told(), [])
      assert.isTrue(yield* session.isNeeded)
      yield* step('item/completed', 'test')
      yield* push(completed)
      yield* settle
      assert.deepStrictEqual(told(), [['dev']])
      yield* push(started)
      yield* settle
      data = [dev, unnamed]
      yield* look
      assert.deepStrictEqual(told(), [['dev'], ['dev', 'unnamed']])
      // Codex tells the end of what the user stopped as a failure.
      yield* session.stopTask('dev')
      const failed = { status: 'failed', exitCode: 143, aggregatedOutput: 'ready' }
      const item = { type: 'commandExecution', id: 'dev', command: 'dev', ...failed }
      yield* push({ method: 'item/completed', params: { threadId: 't', turnId: '1', item } })
      yield* settle
      assert.deepStrictEqual(summary(events.slice(-2, -1)), ['Command interrupted ready'])
      // Without waiting for the next look.
      assert.deepStrictEqual(told().at(-1), ['unnamed'])
    }),
  )

  it.effect('does not wait for a turn that was never sent', () =>
    Effect.gen(function* () {
      const { requests, server } = yield* scripted({ ...signedIn, 'skills/list': SILENCE })
      const scope = yield* Scope.make()
      const session = yield* Scope.provide(openSession(server, PARAMS, null, []), scope)
      const sending = yield* Effect.forkChild(session.sendTurn('/pdf', UNSET, []))
      yield* settle
      assert.strictEqual(requests('skills/list').length, 1)
      yield* Fiber.interrupt(sending)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* settle
      assert.isDefined(closing.pollUnsafe())
    }),
  )

  it('tells why a turn failed in words, also when Codex passes on raw JSON', () => {
    const reasonOf = (message: string) => {
      const params = { threadId: 't', turn: { id: '1', status: 'failed', error: { message } } }
      const event = translateNotification('turn/completed', params)
      return event?._tag === 'TurnEnded' && event.failure?.reason
    }
    for (const raw of ['{"error":{"message":"No."}}', '{"message":"No."}', '{"detail":"No."}', ' {"detail":"No."}\n'])
      assert.strictEqual(reasonOf(raw), 'No.')
    for (const other of [
      'No.',
      '{"error":',
      '{"code":4}',
      '{"message":""}',
      '{"detail":[{"a":1}]}',
      '[1]',
      'null',
      '7',
    ])
      assert.strictEqual(reasonOf(other), other)
  })

  it.effect('gets images as files, and shows its plan in one place', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      yield* session.sendTurn('look', UNSET, [], ['/a.png'])
      yield* session.sendTurn(' ', UNSET, [], ['/b.png'])
      assert.deepStrictEqual(
        requests('turn/start').map(({ params }) => params?.input),
        [
          [
            { type: 'localImage', path: '/a.png' },
            { type: 'text', text: 'look', text_elements: [] },
          ],
          [{ type: 'localImage', path: '/b.png' }],
        ],
      )
      const plan = (status: string) => ({
        method: 'turn/plan/updated',
        params: { threadId: 't', turnId: '1', explanation: null, plan: [{ step: 'Look', status }] },
      })
      yield* push(started)
      yield* push(plan('inProgress'))
      yield* push(plan('completed'))
      yield* settle
      const items = events.flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item] : []))
      assert.deepStrictEqual(
        items.map(({ content, id }) => ({ id, steps: content._tag === 'Plan' && content.steps })),
        (['running', 'completed'] as const).map((status) => ({
          id: itemId('1', 'plan'),
          steps: [{ text: 'Look', status }],
        })),
      )
    }),
  )

  it('shows what a web search found or looked at', () => {
    const page = (url: string, title: string | null = 'Release 3.0.0') => ({
      type: 'text_result',
      snippet: 'x',
      title,
      url,
    })
    const release = 'https://sqlite.org/3_0_0.html'
    const search = { type: 'search', query: 'sqlite 3', queries: null }
    for (const [action, results, input, output] of [
      [
        search,
        [page(release), page('https://sqlite.org/news.html', null), page(release), { type: 'new' }],
        'sqlite 3',
        `Release 3.0.0 — ${release}\nhttps://sqlite.org/news.html`,
      ],
      [
        { type: 'findInPage', url: null, pattern: '2004' },
        [page(release), page(release)],
        `“2004” in Release 3.0.0 — ${release}`,
        `Release 3.0.0 — ${release}`,
      ],
      [{ type: 'openPage', url: release }, null, release, ''],
      [{ type: 'openPage', url: null }, null, 'sqlite 3', ''],
      [{ type: 'findInPage', url: null, pattern: '2004' }, null, 'sqlite 3', ''],
      [{ type: 'new' }, 'odd', 'sqlite 3', ''],
      [null, null, 'sqlite 3', ''],
    ] as const) {
      const item = { type: 'webSearch', id: 'w', query: 'sqlite 3', action, results }
      const told = translateNotification('item/completed', { turnId: '1', item })
      assert.deepStrictEqual(told?._tag === 'ItemUpdated' && told.item.content, {
        _tag: 'Tool',
        name: 'Web search',
        input,
        output,
      })
    }
  })

  it('says with which code a command failed, as Claude does', () => {
    const shown = (status: string, end: object, aggregatedOutput: string | null = null) => {
      const item = { type: 'commandExecution', id: 'c', command: 'make', status, aggregatedOutput, ...end }
      const told = translateNotification('item/completed', { turnId: '1', item })
      return told?._tag === 'ItemUpdated' && told.item.content._tag === 'Command' ? told.item.content.output : null
    }
    assert.strictEqual(shown('failed', { exitCode: 127 }), 'Exit code 127')
    assert.strictEqual(shown('failed', { exitCode: 1 }, 'no\n'), 'Exit code 1\nno\n')
    // Codex says -1 when nothing could be started.
    for (const none of [{ exitCode: 0 }, { exitCode: -1 }, { exitCode: null }, {}])
      assert.strictEqual(shown('failed', none, 'no'), 'no')
    assert.strictEqual(shown('declined', { exitCode: 1 }), '')
    assert.strictEqual(shown('completed', { exitCode: 0 }, 'yes'), 'yes')
  })

  it('says where a command ran, if not in its folder', () => {
    const cwds = ['/r/docs', '/r/shop'].map((cwd) => {
      const item = {
        type: 'commandExecution',
        id: 'c',
        command: 'make',
        cwd,
        status: 'completed',
        aggregatedOutput: '',
      }
      const told = translateNotification('item/completed', { turnId: '1', item }, [], '/r/shop')
      return told?._tag === 'ItemUpdated' && told.item.content._tag === 'Command' ? told.item.content.cwd : null
    })
    assert.deepStrictEqual(cwds, ['/r/docs', undefined])
  })

  it('shows that Codex waits, how long, and from a minute on until when', () => {
    const shown = (method: string, item: object) =>
      translateNotification(method, { turnId: '1', item: { type: 'sleep', id: 's', startedAtMs: 1000, ...item } })
    const wait = (status: 'running' | 'completed', name: string): ProviderEvent => ({
      _tag: 'ItemUpdated',
      item: { id: itemId('1', 's'), status, content: { _tag: 'Tool', name, input: '', output: '' } },
    })
    for (const [durationMs, name, restsUntil] of [
      [1000, 'Wait 1 second'],
      [59_000, 'Wait 59 seconds'],
      [60_000, 'Wait 1 minute', 61_000],
      [600_000, 'Wait 10 minutes', 601_000],
      [5_400_000, 'Wait 1 hour 30 minutes', 5_401_000],
      [null, 'Wait'],
    ] as const) {
      const begun = { ...wait('running', name), ...(restsUntil && { restsUntil }) }
      assert.deepStrictEqual(shown('item/started', { durationMs }), begun)
      assert.deepStrictEqual(shown('item/completed', { durationMs }), wait('completed', name))
    }
  })

  it.effect('shows a picture that Codex looks at, as long as it is there', () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), 'seen-'))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true })))
      const [shot, large, gone] = ['shot.png', 'large.png', 'gone.png'].map((name) => join(folder, name)) as [
        string,
        string,
        string,
      ]
      writeFileSync(shot, 'picture')
      writeFileSync(large, Buffer.alloc(MAX_KEPT + 1))
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      for (const path of [shot, large, gone, folder]) {
        const before = events.length
        const params = { threadId: 't', turnId: '1', item: { type: 'imageView', id: path, path } }
        yield* push({ method: 'item/started', params })
        yield* push({ method: 'item/completed', params })
        while (events.length < before + 2) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
        const content = { _tag: 'Tool', name: `Read ${path}`, input: '', output: '' } as const
        const item = { id: itemId('1', path), content }
        assert.deepStrictEqual(events.slice(before), [
          { _tag: 'ItemUpdated', item: { ...item, status: 'running' } },
          {
            _tag: 'ItemUpdated',
            item: { ...item, status: 'completed' },
            ...(path === shot && { seen: [Buffer.from('picture').toString('base64')] }),
          },
        ])
        assert.strictEqual(summaryOf([{ ...item, status: 'completed' }]), 'Read 1 file')
      }
    }),
  )

  it.effect('takes a message while it works, and says when its model got it', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted({
        ...signedIn,
        'turn/steer': ({ input: [{ text }] }: { input: [{ text: string }] }) =>
          text === 'late' ? new Error('no active turn to steer') : { turnId: '1' },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const steer = (text: string) => session.steer(QueuedId.make(text), text, [])
      yield* session.sendTurn('one', UNSET, [])
      yield* Effect.flip(steer('early'))
      assert.lengthOf(requests('turn/steer'), 0)
      yield* push(started)
      yield* settle
      yield* steer('two')
      assert.deepStrictEqual(
        requests('turn/steer').map(({ params }) => params),
        [
          {
            threadId: 't',
            clientUserMessageId: 'two',
            input: [{ type: 'text', text: 'two', text_elements: [] }],
            expectedTurnId: '1',
          },
        ],
      )
      const message = (id: string, clientId: string | null) => ({
        method: 'item/completed',
        params: { threadId: 't', turnId: '1', item: { type: 'userMessage', id, clientId, content: [] } },
      })
      yield* push(message('1', null))
      yield* settle
      assert.notInclude(
        events.map(({ _tag }) => _tag),
        'Steered',
      )
      yield* push(message('2', 'two'))
      yield* settle
      assert.deepStrictEqual(events.at(-1), { _tag: 'Steered', id: QueuedId.make('two') })
      yield* Effect.flip(steer('late'))
    }),
  )

  it.effect('ends its goal with a Stop, and one that a crash cut off before it can go on by itself', () =>
    Effect.gen(function* () {
      const goal = (status: string) => ({
        method: 'thread/goal/updated',
        params: { threadId: 't', turnId: '1', goal: { objective: 'Tidy up', status } },
      })
      const interrupted = {
        method: 'turn/completed',
        params: { threadId: 't', turn: { id: '1', status: 'interrupted' } },
      }
      const stopped = Effect.fnUntraced(function* (status: string, answer: unknown = { cleared: true }) {
        const { push, requests, server } = yield* scripted({ ...signedIn, 'thread/goal/clear': answer })
        const session = yield* openSession(server, PARAMS, null, [])
        const { events } = yield* listen(session)
        yield* session.sendTurn('hi', UNSET, [])
        yield* push(started)
        yield* push(goal(status))
        yield* settle
        yield* session.interrupt
        yield* push(interrupted)
        yield* settle
        return { asked: requests('thread/goal/clear').length, events: summary(events) }
      })
      assert.deepStrictEqual(yield* stopped('active'), { asked: 1, events: ['TurnStarted', 'TurnEnded ok', 'Notice'] })
      assert.deepStrictEqual(yield* stopped('complete'), { asked: 0, events: ['TurnStarted', 'TurnEnded ok'] })
      assert.deepStrictEqual(yield* stopped('active', new Error('no')), {
        asked: 1,
        events: ['TurnStarted', 'TurnEnded ok'],
      })

      for (const [status, answers, notices] of [
        ['active', ['thread/goal/get', 'thread/goal/clear', 'thread/resume'], ['Notice']],
        ['paused', ['thread/goal/get', 'thread/resume'], []],
      ] as const) {
        const { sent, server } = yield* scripted({
          ...signedIn,
          'thread/resume': signedIn['thread/start'],
          'thread/goal/get': { goal: { objective: 'Tidy up', status } },
        })
        const { events } = yield* listen(yield* openSession(server, PARAMS, 't', []))
        yield* settle
        assert.deepStrictEqual(
          sent.flatMap(({ method }) => (method?.startsWith('thread/') ? [method] : [])),
          [...answers],
        )
        assert.deepStrictEqual(summary(events), [...notices])
      }
    }),
  )

  it.effect('works until its goal is reached, not until the next of its turns ends', () =>
    Effect.gen(function* () {
      const goal = (status: string) => ({
        method: 'thread/goal/updated',
        params: { threadId: 't', turnId: '1', goal: { objective: 'Tidy up', status } },
      })
      const turn = (method: string, id: string, status: string) => ({
        method,
        params: { threadId: 't', turn: { id, status } },
      })
      const { push, requests, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, push), settle)
      const begin = Effect.andThen(session.sendTurn('hi', UNSET, []), say(started, goal('active')))
      const told = () => summary(events.splice(0))

      yield* begin
      yield* say(completed)
      yield* TestClock.adjust('1 second')
      yield* say(turn('turn/started', '2', 'inProgress'))
      yield* TestClock.adjust('9 seconds')
      assert.deepStrictEqual(told(), ['TurnStarted'])
      yield* say(goal('complete'), turn('turn/completed', '2', 'completed'))
      assert.deepStrictEqual(told(), ['TurnEnded ok'])

      yield* begin
      yield* say(completed)
      assert.deepStrictEqual(told(), ['TurnStarted'])
      yield* TestClock.adjust('3 seconds')
      yield* settle
      assert.deepStrictEqual(told(), ['TurnEnded ok'])

      yield* begin
      yield* say(completed, goal('blocked'))
      assert.deepStrictEqual(told(), ['TurnStarted', 'TurnEnded ok'])

      // Stopped between two turns.
      yield* begin
      yield* say(completed)
      yield* session.interrupt
      yield* say(turn('turn/started', '2', 'inProgress'))
      assert.deepStrictEqual(requests('turn/interrupt').at(-1)?.params, { threadId: 't', turnId: '2' })
      yield* say(turn('turn/completed', '2', 'interrupted'))
      assert.lengthOf(requests('thread/goal/clear'), 1)
      assert.sameMembers(told(), ['TurnStarted', 'TurnEnded ok', 'Notice'])

      yield* begin
      yield* say(completed)
      yield* session.interrupt
      yield* say({ method: 'thread/goal/cleared', params: { threadId: 't' } })
      assert.sameMembers(told(), ['TurnStarted', 'TurnEnded ok', 'Notice'])
    }),
  )

  it.effect('works until the subagents of its turn are done, and takes messages meanwhile', () =>
    Effect.gen(function* () {
      const turn = (threadId: string, id: string, status?: string) => ({
        method: status === undefined ? 'turn/started' : 'turn/completed',
        params: { threadId, turn: { id, status } },
      })
      const item = (threadId: string, turnId: string, it: object) => ({
        method: 'item/completed',
        params: { threadId, turnId, item: it },
      })
      const read = (id: string) => item('t', '2', { type: 'userMessage', id, clientId: id, content: [] })
      const setUp = Effect.gen(function* () {
        const codex = yield* scripted({
          ...signedIn,
          'thread/read': { thread: { parentThreadId: 't' } },
          'thread/backgroundTerminals/list': { data: [] },
          'turn/start': ({ clientUserMessageId }: { clientUserMessageId?: string }) =>
            clientUserMessageId === 'refused' ? new Error('no') : {},
        })
        const session = yield* openSession(codex.server, PARAMS, null, [])
        const { cards, events } = yield* listen(session)
        const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, codex.push), settle)
        yield* session.sendTurn('hi', UNSET, [])
        yield* say(started, turn('child', '9'))
        return { ...codex, cards, say, session, told: () => summary(events.splice(0)) }
      })
      const steer = (id: string) => [QueuedId.make(id), id, []] as const

      const one = yield* setUp
      yield* one.say(completed)
      yield* TestClock.adjust('10 minutes')
      yield* settle
      yield* one.push({
        id: 1,
        method: 'item/fileChange/requestApproval',
        params: { threadId: 'child', turnId: '9', itemId: 'p' },
      })
      yield* settle
      assert.lengthOf(one.cards(), 1)
      yield* one.session.respond(ApprovalId.make('1'), 'accept')
      assert.deepStrictEqual(one.replies(), [{ id: 1, result: { decision: 'accept' } }])
      yield* one.say(item('child', '9', { type: 'agentMessage', id: 'm', text: 'Done' }))
      assert.notInclude(one.told(), 'TurnEnded ok')
      yield* one.say(turn('child', '9', 'completed'))
      assert.deepStrictEqual(one.told(), ['Subagent completed', 'TurnEnded ok'])

      // A message begins a turn, and what follows is one with the turn before.
      const two = yield* setUp
      yield* two.session.steer(...steer('missed'))
      yield* two.say(completed)
      yield* two.session.steer(...steer('more'))
      yield* Effect.flip(two.session.steer(...steer('refused')))
      assert.deepStrictEqual(
        two.requests('turn/start').map(({ params }) => params?.clientUserMessageId),
        [undefined, 'missed', 'more', 'refused'],
      )
      yield* two.say(turn('child', '9', 'completed'))
      assert.notInclude(two.told(), 'TurnEnded ok')
      yield* two.say(turn('t', '2'), read('missed'), read('more'))
      assert.deepStrictEqual(two.told(), ['Steered', 'Steered'])
      yield* two.say(turn('t', '2', 'completed'))
      assert.deepStrictEqual(two.told(), ['TurnEnded ok'])

      // Stopped while only they work.
      const three = yield* setUp
      yield* three.say(completed)
      yield* three.session.interrupt
      yield* settle
      assert.deepStrictEqual(
        three.requests('turn/interrupt').map(({ params }) => params),
        [{ threadId: 'child', turnId: '9' }],
      )
      yield* three.say(turn('child', '9', 'interrupted'))
      assert.strictEqual(three.told().at(-1), 'TurnEnded ok')
      yield* TestClock.adjust('10 seconds')
      yield* three.session.sendTurn('go on', UNSET, [])
      yield* three.say(started)
      assert.deepStrictEqual(three.told(), ['TurnStarted'])
    }),
  )

  it.effect('ends a turn once, whatever happens while its subagents work', () =>
    Effect.gen(function* () {
      const turn = (threadId: string, id: string, status?: string) => ({
        method: status === undefined ? 'turn/started' : 'turn/completed',
        params: { threadId, turn: { id, status } },
      })
      const command = (threadId: string, id: string) => ({
        method: 'item/started',
        params: { threadId, turnId: '9', item: { type: 'commandExecution', id, command: id, status: 'inProgress' } },
      })
      const goal = (status: string) => ({
        method: 'thread/goal/updated',
        params: { threadId: 't', turnId: '1', goal: { objective: 'x', status } },
      })
      const setUp = Effect.fnUntraced(function* (answers: Record<string, unknown> = {}) {
        const codex = yield* scripted({
          ...signedIn,
          'thread/read': { thread: { parentThreadId: 't' } },
          'thread/backgroundTerminals/terminate': { terminated: true },
          'thread/backgroundTerminals/list': ({ threadId }: { threadId: string }) => ({
            data: threadId === 'child' ? [{ itemId: 'server', processId: 'p', command: 'serve' }] : [],
          }),
          ...answers,
        })
        const session = yield* openSession(codex.server, PARAMS, null, [])
        const { events } = yield* listen(session)
        const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, codex.push), settle)
        const count = (method: string) => codex.requests(method).length
        const ends = () => summary(events).filter((it) => it.startsWith('TurnEnded')).length
        yield* session.sendTurn('hi', UNSET, [])
        yield* say(started, turn('child', '9'))
        const steer = (id: string) => session.steer(QueuedId.make(id), id, [])
        return { ...codex, say, session, count, ends, steer }
      })
      const DONE = turn('child', '9', 'completed')

      // A goal is over, and nobody has read the message.
      const one = yield* setUp()
      yield* one.say(goal('active'))
      yield* one.steer('late')
      yield* one.say(completed, goal('blocked'))
      assert.strictEqual(one.count('turn/start'), 2)
      yield* one.say(turn('t', '2'), turn('t', '2', 'completed'), DONE)
      assert.strictEqual(one.ends(), 1)

      // One that Stop can't end holds no later turn for long.
      const two = yield* setUp()
      yield* two.session.interrupt
      yield* two.say(turn('t', '1', 'interrupted'))
      yield* two.session.sendTurn('go on', UNSET, [])
      yield* two.say(turn('t', '2'), turn('t', '2', 'completed'))
      yield* TestClock.adjust('10 seconds')
      yield* settle
      assert.strictEqual(two.ends(), 2)

      // The last subagent ends with the turn: the message is sent after it, not also before.
      const three = yield* setUp()
      yield* three.steer('late')
      yield* three.push(completed)
      yield* three.say(DONE)
      assert.deepStrictEqual([three.ends(), three.count('turn/start')], [1, 1])

      // What a subagent left running in an earlier turn is spared, and what one of this turn left is not.
      const four = yield* setUp()
      yield* four.say(command('child', 'server'), completed, DONE)
      yield* four.session.sendTurn('go on', UNSET, [])
      yield* four.say(turn('t', '2'))
      yield* four.session.interrupt
      yield* four.say(turn('t', '2', 'interrupted'))
      assert.deepStrictEqual([four.ends(), four.count('thread/backgroundTerminals/terminate')], [2, 0])
      const five = yield* setUp()
      yield* five.say(command('child', 'server'), turn('other', '7'), completed, DONE)
      yield* five.session.interrupt
      yield* settle
      assert.deepStrictEqual([five.ends(), five.count('thread/backgroundTerminals/terminate')], [1, 1])

      // Not over before its commands are.
      const six = yield* setUp({ 'thread/backgroundTerminals/terminate': SILENCE })
      yield* six.say(command('child', 'server'), completed)
      yield* six.session.interrupt
      yield* six.say(turn('child', '9', 'interrupted'))
      assert.strictEqual(six.ends(), 0)
      yield* TestClock.adjust('5 seconds')
      yield* settle
      assert.strictEqual(six.ends(), 1)

      // The turn ends while it is given a message.
      const seven = yield* setUp({ 'turn/steer': SILENCE })
      const giving = yield* Effect.forkChild(seven.steer('late'))
      yield* settle
      yield* seven.say(completed)
      const { id } = seven.sent.find(({ method }) => method === 'turn/steer') ?? assert.fail()
      yield* seven.say({ id, error: { code: -1, message: 'no active turn to steer' } })
      yield* Fiber.join(giving)
      assert.strictEqual(seven.count('turn/start'), 2)

      // Stopped just as a message begins a turn.
      const eight = yield* setUp()
      yield* eight.say(completed)
      yield* eight.steer('more')
      yield* eight.session.interrupt
      yield* settle
      assert.strictEqual(eight.ends(), 0)
      yield* eight.say(turn('t', '2'))
      assert.deepStrictEqual(eight.requests('turn/interrupt').at(-1)?.params, { threadId: 't', turnId: '2' })
      yield* eight.say(turn('t', '2', 'interrupted'))
      yield* TestClock.adjust('10 seconds')
      yield* settle
      assert.strictEqual(eight.ends(), 1)

      // Stopped between two turns of a goal.
      const nine = yield* setUp()
      yield* nine.say(goal('active'), completed)
      yield* nine.session.interrupt
      yield* settle
      yield* TestClock.adjust('10 seconds')
      yield* settle
      assert.deepStrictEqual([nine.ends(), nine.count('thread/goal/clear')], [1, 1])
    }),
  )

  it.effect('tells the end of a stopped turn before the next that its goal had begun by then', () =>
    Effect.gen(function* () {
      const turn = (threadId: string, id: string, status?: string) => ({
        method: status === undefined ? 'turn/started' : 'turn/completed',
        params: { threadId, turn: { id, status } },
      })
      const codex = yield* scripted({
        ...signedIn,
        'thread/read': { thread: { parentThreadId: 't' } },
        'thread/goal/clear': SILENCE,
      })
      const session = yield* openSession(codex.server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, codex.push), settle)
      yield* session.sendTurn('hi', UNSET, [])
      const goal = { threadId: 't', goal: { objective: 'x', status: 'active' } }
      yield* say(started, turn('child', '9'), { method: 'thread/goal/updated', params: goal }, completed)
      yield* session.interrupt
      yield* say(turn('child', '9', 'completed'))
      assert.notInclude(summary(events), 'TurnEnded ok')
      const [clear] = codex.requests('thread/goal/clear')
      yield* say(turn('t', '2'), { id: clear?.id, result: {} })
      assert.deepStrictEqual(
        summary(events).filter((it) => it.startsWith('Turn')),
        ['TurnStarted', 'TurnEnded ok', 'TurnStarted'],
      )
    }),
  )

  it.effect('gives no turn a message that was for the one before, when that took long to prepare', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted({
        ...signedIn,
        'skills/list': SILENCE,
        'thread/read': { thread: { parentThreadId: 't' } },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      yield* listen(session)
      const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, push), settle)
      yield* session.sendTurn('hi', UNSET, [])
      yield* say(started)
      const late = yield* Effect.forkChild(Effect.flip(session.steer(QueuedId.make('a'), '/a', [])))
      yield* settle
      const failed = { threadId: 't', turn: { id: '1', status: 'failed', error: { message: 'Broke.' } } }
      yield* say({ method: 'turn/completed', params: failed })
      // The chat sends what it was not told of anew. Then only a subagent works, so that a message would begin a turn.
      yield* session.sendTurn('a', UNSET, [])
      const next = { threadId: 't', turn: { id: '2', status: 'completed' } }
      yield* say(
        { method: 'turn/started', params: next },
        { method: 'turn/started', params: { threadId: 'child', turn: { id: '9' } } },
        { method: 'turn/completed', params: next },
        { id: requests('skills/list')[0]?.id, result: { data: [] } },
      )
      yield* Fiber.join(late)
      assert.deepStrictEqual([requests('turn/steer').length, requests('turn/start').length], [0, 2])
    }),
  )

  it.effect('gives a message that a turn of its goal did not read to the next', () =>
    Effect.gen(function* () {
      const goal = {
        method: 'thread/goal/updated',
        params: { threadId: 't', goal: { objective: 'x', status: 'active' } },
      }
      const turn = (method: string, id: string) => ({
        method,
        params: { threadId: 't', turn: { id, status: 'completed' } },
      })
      const { push, requests, server } = yield* scripted({
        ...signedIn,
        'turn/steer': ({ input: [{ text }] }: { input: [{ text: string }] }) =>
          text === 'refused' ? new Error('no') : {},
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, push), settle)
      const read = (clientId: string) => ({
        method: 'item/completed',
        params: { threadId: 't', turnId: '1', item: { type: 'userMessage', id: clientId, clientId, content: [] } },
      })
      const given = () =>
        requests('turn/steer').map(({ params }) => [params?.clientUserMessageId, params?.expectedTurnId])

      yield* session.sendTurn('hi', UNSET, [])
      yield* say(started, goal)
      yield* session.steer(QueuedId.make('read'), 'read', [])
      yield* session.steer(QueuedId.make('missed'), 'missed', [])
      yield* Effect.flip(session.steer(QueuedId.make('refused'), 'refused', []))
      yield* say(read('read'), completed, turn('turn/started', '2'))
      const twice = [
        ['read', '1'],
        ['missed', '1'],
        ['refused', '1'],
        ['missed', '2'],
      ]
      assert.deepStrictEqual(given(), twice)
      yield* say(read('missed'), turn('turn/completed', '2'), turn('turn/started', '3'))
      assert.deepStrictEqual(given(), twice)
      assert.deepStrictEqual(summary(events), ['TurnStarted', 'Steered', 'Steered'])

      // Once the end is told, the message is sent as one of its own.
      yield* session.steer(QueuedId.make('late'), 'late', [])
      yield* say(turn('turn/completed', '3'))
      yield* TestClock.adjust('3 seconds')
      yield* say(turn('turn/started', '4'), turn('turn/completed', '4'), turn('turn/started', '5'))
      assert.deepStrictEqual(given(), [...twice, ['late', '3']])
    }),
  )
  it.effect('empties what it had begun to say when that is said anew, and keeps it when it is not', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      const item = (method: string, id: string, turnId = '1', type = 'agentMessage', text = '') => ({
        method: `item/${method}`,
        params: { threadId: 't', turnId, item: { type, id, text, summary: [] } },
      })
      const retry = {
        method: 'error',
        params: { threadId: 't', error: { message: 'Reconnecting... 1/5' }, willRetry: true },
      }
      const say = (...messages: ReadonlyArray<object>) => Effect.andThen(Effect.forEach(messages, push), settle)
      const said = () => {
        const all = events.splice(0).flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item] : []))
        return all.map(({ content, id, status }) => [id, status, 'text' in content && content.text])
      }
      yield* session.sendTurn('hi', UNSET, [])
      // The first two as a real Codex says them, then without a word of the retry.
      yield* say(started, item('started', 'a'), retry, item('started', 'b'), item('started', 'c', '1', 'reasoning'))
      assert.deepStrictEqual(said(), [
        ['1/a', 'running', ''],
        ['1/a', 'completed', ''],
        ['1/b', 'running', ''],
        // Beside it for as long as it only thinks: it may be stopped, or break too.
        ['1/c', 'running', ''],
      ])
      yield* say(item('started', 'c', '1', 'reasoning'), item('completed', 'c', '1', 'reasoning'))
      yield* say(item('started', 'd'), item('completed', 'd', '1', 'agentMessage', 'Hi'), item('started', 'e'), retry)
      assert.deepStrictEqual(said(), [
        ['1/c', 'running', ''],
        ['1/b', 'completed', ''],
        ['1/c', 'completed', ''],
        ['1/d', 'running', ''],
        ['1/d', 'completed', 'Hi'],
        ['1/e', 'running', ''],
      ])
      // A question waits while the model goes on.
      yield* say(item('completed', 'e'), item('started', 'q', '1', 'agentMessage', 'Tea?'), item('started', 'g'))
      assert.deepStrictEqual(
        said().map(([id, status]) => [id, status]),
        [
          ['1/e', 'completed'],
          ['1/q', 'running'],
          ['1/g', 'running'],
        ],
      )
      // It gave up, or was stopped.
      yield* say(completed, { method: 'turn/started', params: { threadId: 't', turn: { id: '2' } } })
      yield* say(item('started', 'f', '2'))
      assert.deepStrictEqual(said(), [['2/f', 'running', '']])
      yield* say(
        item('started', 'h', '2', 'reasoning'),
        item('started', 'i', '2', 'reasoning'),
        item('started', 'j', '2'),
      )
      assert.deepStrictEqual(said(), [
        ['2/h', 'running', ''],
        ['2/h', 'completed', ''],
        ['2/i', 'running', ''],
        ['2/f', 'completed', ''],
        ['2/i', 'completed', ''],
        ['2/j', 'running', ''],
      ])
    }),
  )
  it.effect('says when it made the conversation shorter', () =>
    Effect.gen(function* () {
      const { push, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, PARAMS, null, [])
      const { events } = yield* listen(session)
      yield* session.sendTurn('go on', UNSET, [])
      yield* push(started)
      const item = { type: 'contextCompaction', id: 'c' }
      yield* push({ method: 'item/started', params: { threadId: 't', turnId: '1', item } })
      yield* settle
      assert.deepStrictEqual(events.at(-1), { _tag: 'Retrying', retry: { _tag: 'Shortening' } })
      assert.isFalse(events.some((event) => event._tag === 'ItemUpdated'))
      yield* push({ method: 'item/completed', params: { threadId: 't', turnId: '1', item } })
      yield* settle
      const items = events.flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item] : []))
      assert.deepStrictEqual(
        items.map(({ content }) => content),
        [{ _tag: 'Notice', text: SUMMARISED.codex }],
      )
      assert.deepStrictEqual(events.at(-1), { _tag: 'StartedOver', readsMemory: false })
    }),
  )

  it.effect('does not list models without a sign-in', () =>
    Effect.gen(function* () {
      const { server } = yield* scripted({ 'account/read': { account: null, requiresOpenaiAuth: true } })
      assert.include((yield* Effect.flip(listModels(server, '/'))).message, 'not signed in')
    }),
  )

  it.effect('lists all pages of models, and the ones the user has configured', () =>
    Effect.gen(function* () {
      const model = (name: string, isDefault: boolean, serviceTiers: ReadonlyArray<object>, ...more: string[]) => ({
        model: name,
        displayName: name,
        supportedReasoningEfforts: ['low', ...more].map((reasoningEffort) => ({ reasoningEffort })),
        defaultReasoningEffort: 'low',
        serviceTiers,
        isDefault,
      })
      const config: Json = {}
      const { server } = yield* scripted({
        ...signedIn,
        'model/list': ({ cursor }: Json) =>
          cursor === null
            ? { data: [model('sol', true, [{ id: 'priority', name: 'Fast' }], 'ultra')], nextCursor: 'more' }
            : { data: [model('luna', false, [])], nextCursor: null },
        'config/read': () => ({ config }),
      })
      const { defaults, models } = yield* listModels(server, '/')
      assert.deepStrictEqual(defaults, { ...UNSET, model: 'sol', effort: 'low' })
      assert.deepStrictEqual(
        models.map(({ efforts, id, speeds, ultracode }) => [id, speeds.map((speed) => speed.id), efforts, ultracode]),
        [
          ['sol', ['default', 'priority'], ['low'], true],
          ['luna', [], ['low'], false],
        ],
      )
      Object.assign(config, { model: 'mine', model_reasoning_effort: 'high', service_tier: 'fast' })
      const mine = { model: 'mine', effort: 'high', speed: 'priority', ultracode: null }
      assert.deepStrictEqual((yield* listModels(server, '/')).defaults, mine)
      const ultra = Effect.fnUntraced(function* (model: string) {
        Object.assign(config, { model, model_reasoning_effort: 'ultra', service_tier: null })
        const { defaults } = yield* listModels(server, '/')
        return [defaults.effort, defaults.ultracode]
      })
      assert.deepStrictEqual(yield* ultra('sol'), ['low', true])
      assert.deepStrictEqual(yield* ultra('luna'), ['low', null])
    }),
  )

  it.effect('gives a conversation that it takes up only the folders of now', () =>
    Effect.gen(function* () {
      const { requests, server } = yield* scripted({ ...signedIn, 'thread/resume': signedIn['thread/start'] })
      yield* openSession(server, PARAMS, 'old', [])
      const [resumed] = requests('thread/resume')
      assert.deepStrictEqual(resumed?.params?.runtimeWorkspaceRoots, ['/repo'])
    }),
  )

  it.effect('says when it no longer has the conversation, and not when something else is wrong', () =>
    Effect.gen(function* () {
      const lost = Effect.fnUntraced(function* (message: string) {
        const { server } = yield* scripted({ ...signedIn, 'thread/resume': new Error(message) })
        return (yield* Effect.flip(openSession(server, PARAMS, 'old', []))).isLost
      })
      assert.isTrue(yield* lost('no rollout found for thread id old'))
      assert.isFalse(yield* lost('model is not supported'))
    }),
  )

  it.effect('drops an MCP server that clashes with one of Codex’s own', () =>
    Effect.gen(function* () {
      const { requests, server } = yield* scripted({
        ...signedIn,
        'thread/start': ({ config }: typeof PARAMS) =>
          'docs' in config.mcp_servers
            ? new Error('failed to load configuration: url is not supported for stdio in `mcp_servers.docs`')
            : { thread: { id: 't' }, model: 'preset' },
      })
      const session = yield* openSession(server, PARAMS, null, [])
      const [notice] = yield* session.events.pipe(Stream.take(1), Stream.runCollect)
      assert.include(notice?._tag === 'Notice' ? notice.text : '', '"docs" from mcp.json skipped')
      const configs = requests('thread/start').map((request) => request.params?.config as typeof PARAMS.config)
      assert.deepStrictEqual(
        configs.map((config) => config.mcp_servers),
        [MCP, { other: MCP.other }],
      )
    }),
  )
})

describe('a question that Codex asks as it goes on', () => {
  // As Codex 0.171 sends it.
  const asked = (questions: unknown) => ({
    threadId: 't',
    turnId: '1',
    item: {
      type: 'agentMessage',
      id: 'call_1',
      text: 'Which do you like better?\n- Tea\n- Coffee',
      phase: 'final_answer',
      delivery: 'async',
      questions,
    },
  })
  const contentFor = (questions: unknown) => {
    const event = translateNotification('item/completed', asked(questions))
    return event?._tag === 'ItemUpdated' ? event.item.content : null
  }

  it('comes with its options, and room for another answer', () => {
    const text = 'Which do you like better?\n- Tea\n- Coffee'
    assert.deepStrictEqual(
      contentFor([
        { title: 'Which do you like better?', options: ['Tea', 'Coffee'] },
        { title: 'Why?', options: null },
      ]),
      {
        _tag: 'AgentMessage',
        text,
        asks: [
          {
            id: '0',
            text: 'Which do you like better?',
            options: [
              { label: 'Tea', description: '' },
              { label: 'Coffee', description: '' },
            ],
            many: false,
            open: true,
            secret: false,
          },
          { id: '1', text: 'Why?', options: [], many: false, open: true, secret: false },
        ],
      },
    )
    for (const none of [null, []]) assert.deepStrictEqual(contentFor(none), { _tag: 'AgentMessage', text })
  })
})

describe('a question to Codex on the side', () => {
  const asking = Effect.fnUntraced(function* (answer: unknown) {
    const codex = yield* scripted({ ...signedIn, 'thread/sample': answer })
    const session = yield* openSession(codex.server, PARAMS, null, [])
    const { events } = yield* listen(session)
    yield* codex.push(started)
    yield* settle
    const prompts = () => codex.requests('thread/sample').map(({ params }) => String(params?.prompt))
    return { ...codex, session, events, prompts }
  })
  const answered = { text: 'Port 5173.', responseId: 'r', sourceTurnId: '1' }

  it.effect('is answered beside the turn and after it, and knows the earlier ones', () =>
    Effect.gen(function* () {
      const { events, prompts, push, requests, session } = yield* asking(answered)
      const before = events.length
      assert.strictEqual(yield* session.askSide('What is 48213?', []), 'Port 5173.')
      const [{ params: { prompt, ...params } = {} } = {}] = requests('thread/sample')
      assert.deepStrictEqual(params, { threadId: 't', expectedTurnId: '1', allowInProgressTurn: true, effort: 'low' })
      assert.match(String(prompt), /^Answer from what is already in this conversation\..*\n\nWhat is 48213\?$/s)
      assert.lengthOf(events, before)
      yield* push(completed)
      yield* settle
      yield* session.askSide('And now?', [{ question: 'Why?', answer: 'Because.' }])
      assert.strictEqual(requests('thread/sample')[1]?.params?.expectedTurnId, '1')
      assert.match(prompts()[1] ?? '', /Why\?\n+Because\.\n+And now\?$/)
    }),
  )

  it.effect('leaves out the oldest of what doesn’t fit, which Codex counts in bytes', () =>
    Effect.gen(function* () {
      const { prompts, session } = yield* asking(answered)
      const earlier = ['first', 'second', 'third'].map((question) => ({ question, answer: '’'.repeat(600) }))
      yield* session.askSide('And now?', earlier)
      const [prompt = ''] = prompts()
      assert.isAtMost(Buffer.byteLength(prompt), 4_000)
      assert.notInclude(prompt, 'first')
      assert.include(prompt, 'second')
      assert.include(prompt, 'third')
      const error = yield* Effect.flip(session.askSide('’'.repeat(1_400), []))
      assert.strictEqual(error.message, 'That is too long for Codex to answer on the side.')
      assert.lengthOf(prompts(), 1)
    }),
  )

  it.effect('says why there is no answer', () =>
    Effect.gen(function* () {
      const why = Effect.fnUntraced(function* (answer: unknown) {
        const { session } = yield* asking(answer)
        return (yield* Effect.flip(session.askSide('What?', []))).message
      })
      assert.strictEqual(yield* why({ ...answered, text: null }), 'Codex needs a tool to answer that.')
      const refused = new Error('{"error":{"message":"The model refused."}}')
      assert.strictEqual(yield* why(refused), 'The model refused.')
      const { server } = yield* scripted({ ...signedIn, 'thread/resume': signedIn['thread/start'] })
      const session = yield* openSession(server, PARAMS, 't', [])
      const error = yield* Effect.flip(session.askSide('What?', []))
      assert.strictEqual(error.message, 'Codex hasn’t begun yet.')
    }),
  )

  it.effect('is given up after 30 seconds, or when nobody waits for it, and the turn goes on', () =>
    Effect.gen(function* () {
      const { requests, session } = yield* asking(SILENCE)
      const cancelled = () => requests('thread/sample/cancel').map(({ params }) => params?.requestId)
      const ids = () => requests('thread/sample').map(({ id }) => id)
      const late = yield* Effect.forkChild(Effect.flip(session.askSide('What?', [])))
      yield* settle
      yield* TestClock.adjust('30 seconds')
      assert.strictEqual((yield* Fiber.join(late)).message, 'Codex didn’t answer within 30 seconds.')
      const closed = yield* Effect.forkChild(session.askSide('What?', []))
      yield* settle
      yield* Fiber.interrupt(closed)
      assert.lengthOf(ids(), 2)
      assert.deepStrictEqual(cancelled(), ids())
      assert.lengthOf(requests('turn/interrupt'), 0)
    }),
  )
})

describe('a draft of Codex', () => {
  const request = { instructions: 'Be short.', text: 'What changed?', settings: { ...UNSET, model: 'luna' } }
  const own = { 'config/read': { config: { mcp_servers: { mail: { command: 'mail' } } } } }
  const item = { type: 'agentMessage', id: 'a', text: 'Fix it' }

  it.effect('is asked for in a thread that is forgotten, without tools', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted({ ...signedIn, ...own })
      const writing = yield* Effect.forkScoped(writeDraft(server, '/tmp', null, request))
      yield* settle
      yield* push(started)
      yield* push({ method: 'item/completed', params: { threadId: 't', turnId: '1', item } })
      yield* push(completed)
      assert.strictEqual(yield* Fiber.join(writing), 'Fix it')
      const [thread] = requests('thread/start')
      assert.include(thread?.params, { ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', cwd: '/tmp' })
      assert.deepInclude(thread?.params?.config, { mcp_servers: { mail: { enabled: false } }, web_search: 'disabled' })
      // Instead of what Codex tells an agent that works in a project, and without the skills that could be of use there.
      assert.include(thread?.params, { baseInstructions: 'Be short.' })
      assert.notProperty(thread?.params, 'developerInstructions')
      assert.deepInclude(thread?.params?.config, { skills: { include_instructions: false } })
      assert.include(requests('turn/start')[0]?.params, { model: 'luna' })
    }),
  )

  it.effect('stops when nobody waits for it, and fails with the reason', () =>
    Effect.gen(function* () {
      const { push, requests, server } = yield* scripted({ ...signedIn, ...own })
      const stopped = yield* Effect.forkScoped(Effect.scoped(writeDraft(server, '/tmp', null, request)))
      yield* settle
      yield* push(started)
      yield* settle
      yield* Fiber.interrupt(stopped)
      assert.strictEqual(requests('turn/interrupt').length, 1)

      const failing = yield* Effect.forkScoped(Effect.scoped(writeDraft(server, '/tmp', null, request)))
      yield* settle
      yield* push(started)
      const error = { message: 'Usage limit reached' }
      yield* push({
        method: 'turn/completed',
        params: { threadId: 't', turn: { id: '1', status: 'failed', error } },
      })
      assert.include((yield* Effect.flip(Fiber.join(failing))).message, 'Usage limit reached')
    }),
  )
})

it.effect('an answer that stays away or can’t be read is told without the names of the protocol', () =>
  Effect.gen(function* () {
    const { server } = yield* scripted({ odd: 1, silent: SILENCE })
    const odd = yield* Effect.flip(server.request('odd', {}, Schema.String))
    assert.strictEqual(odd.message, 'Codex gave an answer that Hearthside can’t read. Update Codex or Hearthside.')
    const silent = yield* Effect.forkScoped(Effect.flip(server.request('silent', {}, Schema.String)))
    yield* TestClock.adjust('60 seconds')
    assert.strictEqual((yield* Fiber.join(silent)).message, 'Codex didn’t answer. Try again.')
  }),
)
