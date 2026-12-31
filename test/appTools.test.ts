import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it as effectIt } from '@effect/vitest'
import { Effect, Layer, Option, type Scope, Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_SERVER, AppTools, pastProxies } from '../src/backend/appTools/access.ts'
import { agentTools, FOLLOW_UP } from '../src/backend/appTools/followUp.ts'
import { layer as appTools } from '../src/backend/appTools/layer.ts'
import { type Client, startMcpServer, type ToolResult } from '../src/backend/appTools/mcpServer.ts'
import { planText } from '../src/backend/appTools/planLeft.ts'
import { afterCall, type Steps } from '../src/backend/appTools/steps.ts'
import { distance, timeOf } from '../src/backend/appTools/time.ts'
import { makeCareStore } from '../src/backend/care/CareStore.ts'
import { queryOptions } from '../src/backend/claude/config.ts'
import { introFor, threadParams, withAppTools } from '../src/backend/codex/config.ts'
import { Drivers, type Home, type ProviderDriver, ProviderError } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { Examples } from '../src/backend/examples/Examples.ts'
import { FollowUps } from '../src/backend/FollowUps.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Lookouts } from '../src/backend/Lookouts.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { SetAsides } from '../src/backend/SetAsides.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import {
  AccountId,
  type Answer,
  type Errand,
  ProjectId,
  type Provider,
  ThreadId,
  type ThreadState,
  UNSET,
  type UsageLimit,
} from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { pretending } from './agents.ts'

const CLAUDE = AccountId.make('claude')
const done = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: false })

describe('the MCP server', () => {
  let server: Awaited<ReturnType<typeof startMcpServer>>
  beforeEach(async () => {
    server = await startMcpServer()
  })
  afterEach(() => server.stop())

  const admit = (call: Client['call'] = async (name) => done(name)) => server.admit({ tools: [FOLLOW_UP], call })
  /** By hand: `fetch` sets its own `Host`. */
  const post = (token: string | null, body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
    new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
      const sent = request(
        server.url,
        {
          method,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(token !== null && { authorization: `Bearer ${token}` }),
            ...headers,
          },
        },
        async (response) => {
          let text = ''
          for await (const chunk of response) text += chunk
          resolve({ status: response.statusCode ?? 0, type: response.headers['content-type'] ?? '', text })
        },
      )
      sent.on('error', reject)
      sent.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
  const rpc = (method: string, params: object = {}, id: number | undefined = 1) => ({
    jsonrpc: '2.0',
    ...(id !== undefined && { id }),
    method,
    params,
  })

  it('goes through the steps of a client', async () => {
    const { token } = admit()
    const hello = await post(token, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} }))
    expect(JSON.parse(hello.text)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
    })
    const other = await post(token, rpc('initialize', { protocolVersion: '1999-01-01' }))
    expect(JSON.parse(other.text).result.protocolVersion).toBe('2025-11-25')
    const told = { jsonrpc: '2.0', method: 'notifications/initialized' }
    expect(await post(token, told)).toMatchObject({ status: 202, text: '' })
    const { tools } = JSON.parse((await post(token, rpc('tools/list'))).text).result
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(['follow_up'])
    const called = await post(token, rpc('tools/call', { name: 'follow_up', arguments: {} }, 7))
    expect(called.type).toBe('text/event-stream')
    expect(JSON.parse(/^data: (.*)$/m.exec(called.text)?.[1] ?? '')).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: done('follow_up'),
    })
    expect(JSON.parse((await post(token, rpc('resources/list'))).text).error.code).toBe(-32601)
  })

  it('lets nobody in but a running agent', async () => {
    const { dismiss, token } = admit()
    const list = rpc('tools/list')
    const status = async (...args: Parameters<typeof post>) => (await post(...args)).status
    expect(await status(null, list)).toBe(401)
    expect(await status(`${token}x`, list)).toBe(401)
    expect(await status(token, list, { origin: 'http://localhost:5173' })).toBe(403)
    expect(await status(token, list, { origin: 'null' })).toBe(403)
    expect(await status(token, list, { host: 'evil.example' })).toBe(403)
    expect(await status(token, list, { host: `localhost:${new URL(server.url).port}` })).toBe(403)
    expect(await status(token, list, { 'content-type': 'text/plain' })).toBe(415)
    expect(await status(token, '', {}, 'GET')).toBe(405)
    expect(await status(token, '{')).toBe(400)
    expect(await status(token, `"${'x'.repeat(1024 * 1024)}"`)).toBe(413)
    expect(await status(token, list)).toBe(200)
    dismiss()
    expect(await status(token, list)).toBe(401)
    expect(new URL(server.url).hostname).toBe('127.0.0.1')
  })

  it('decides on a command as its agent is told to, and else says nothing', async () => {
    const { answerWith, token } = admit()
    const ask = async (token: string) => {
      const { hostname, port } = new URL(server.hookUrl)
      return new Promise<{ status: number; text: string }>((resolve, reject) => {
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
        request({ hostname, port, path: '/hook', method: 'POST', headers }, async (response) => {
          resolve({ status: response.statusCode ?? 0, text: (await response.toArray()).join('') })
        })
          .on('error', reject)
          .end('{"command":"ls"}')
      })
    }
    expect(await ask(token)).toEqual({ status: 200, text: '{}' })
    answerWith(async (input) => ({ heard: input }))
    expect(await ask(token)).toEqual({ status: 200, text: '{"heard":{"command":"ls"}}' })
    expect((await ask(admit().token)).text).toBe('{}')
    expect((await ask('x')).status).toBe(401)
  })

  it('knows which agent asks', async () => {
    const [one, two] = [admit(async () => done('one')), admit(async () => done('two'))]
    const call = rpc('tools/call', { name: 'follow_up' })
    expect((await post(two.token, call)).text).toContain('two')
    expect((await post(one.token, call)).text).toContain('one')
  })

  it('stops what nobody waits for any more', async () => {
    const stops: Array<() => void> = []
    const { dismiss, token } = admit(
      (_, __, stopped) =>
        new Promise((resolve) => {
          stops.push(() => {})
          stopped.addEventListener('abort', () => resolve(done('stopped')))
        }),
    )
    const cancelled = post(token, rpc('tools/call', { name: 'follow_up' }, 3))
    await vi.waitFor(() => expect(stops).toHaveLength(1))
    await post(token, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } })
    expect((await cancelled).text).toContain('stopped')
    const left = post(token, rpc('tools/call', { name: 'follow_up' }, 4))
    await vi.waitFor(() => expect(stops).toHaveLength(2))
    dismiss()
    expect((await left).text).toContain('stopped')
  })

  it('shows signs of life while the user thinks about it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      let answer = (_: ToolResult) => {}
      const { token } = admit(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      )
      const waiting = post(token, rpc('tools/call', { name: 'follow_up', _meta: { progressToken: 'p' } }))
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      vi.advanceTimersByTime(31_000)
      answer(done('agreed'))
      const { text } = await waiting
      expect(text.match(/"progressToken":"p","progress":\d/g)).toHaveLength(2)
      expect(text).toContain('agreed')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a server that can’t start', () => {
  effectIt.effect('leaves out the tools, is tried again by the next session, and started only once', () =>
    Effect.gen(function* () {
      let starts = 0
      const start = async () => {
        starts++
        if (starts === 1) throw new Error('no port')
        return startMcpServer()
      }
      yield* Effect.gen(function* () {
        const { admit, serve } = yield* AppTools
        serve(
          () => [FOLLOW_UP],
          () => async (name) => done(name),
        )
        const id = ThreadId.make('t')
        assert.isNull(yield* admit(id, 'claude'))
        const [one, two] = yield* Effect.all([admit(id, 'claude'), admit(id, 'claude')], { concurrency: 2 })
        assert.isString(one?.url)
        assert.strictEqual(one?.url, two?.url)
        assert.strictEqual(starts, 2)
      }).pipe(Effect.provide(appTools(start)))
    }).pipe(Effect.scoped),
  )
})

describe('how agents get the tools', () => {
  const context = { instructions: 'Be brief.', skillsDir: '/s', memoryDir: '/m', memoryIndex: '', mcpServers: {} }
  const hook = { url: 'http://127.0.0.1:1/hook', answerWith: () => {} }
  const tools = { url: 'http://127.0.0.1:1/mcp', token: 'secret', looksBack: false, hook }

  it('gives them to Claude, which leaves the question to the app', () => {
    const own = { command: 'x' }
    const input = { cwd: '/r', context, bridge: '/b', permission: 'ask', grants: [], tools } as const
    const { mcpServers, settings, systemPrompt } = queryOptions({ ...input, mcpServers: { own } })
    expect(mcpServers).toMatchObject({ own, [APP_SERVER]: { headers: { Authorization: 'Bearer secret' } } })
    expect(settings.permissions.allow).toContain(`mcp__${APP_SERVER}`)
    expect(systemPrompt.append).toMatch(/^Be brief\.\n\n.*follow_up/)
    expect(systemPrompt.append).toContain('mcp__hearthside__steps')
    // Behind a search it isn't used.
    expect(mcpServers).toMatchObject({ [APP_SERVER]: { alwaysLoad: true } })
  })
  it('gives them to Codex, and the token not to the commands that Codex runs', () => {
    const mcp = withAppTools({ config: { own: {} }, needs: [] }, tools)
    const { config } = threadParams('/r', context, mcp, 'full', [])
    expect(JSON.stringify(config)).not.toContain('secret')
    expect(config.mcp_servers).toMatchObject({ own: {}, [APP_SERVER]: { url: tools.url } })
    expect(config).toMatchObject({ shell_environment_policy: { exclude: Object.keys(mcp.env) } })
    expect(Object.values(mcp.env)).toEqual(['secret'])
    expect(introFor('/m', 'ask', [], tools).join()).toContain('follow_up')
    expect(introFor('/m', 'ask', [], tools).join()).toContain('`! gh auth login`')
    expect(introFor('/m', 'ask', [], tools).join()).not.toContain('steps that')
  })
  it('speaks of earlier chats only to who can look there', () => {
    for (const looksBack of [true, false]) {
      const given = { ...tools, looksBack }
      const input = { cwd: '/r', context, bridge: '/b', permission: 'ask', grants: [], mcpServers: {} } as const
      const { append } = queryOptions({ ...input, tools: given }).systemPrompt
      const intro = introFor('/m', 'ask', [], given).join()
      expect([append, intro].map((text) => text.includes('earlier_chats'))).toEqual([looksBack, looksBack])
    }
  })
  it('keeps what they ask this computer away from the user’s proxy', () => {
    expect(pastProxies({})).toEqual({})
    expect(pastProxies({ HTTPS_PROXY: 'p', no_proxy: 'a' }).NO_PROXY).toBe('a,127.0.0.1')
  })
})

describe('steps', () => {
  /** What each call is answered, in turn. */
  const answers = (...calls: ReadonlyArray<unknown>) => {
    let steps: Steps | null = null
    return calls.map((input) => {
      const after = afterCall(steps, input)
      steps = after.steps
      return after.answer
    })
  }

  it('says where the work is and what to call next', () => {
    const next = { next: true }
    expect(answers({ steps: ['Look', 'Fix', 'Test'] }, next, next, next, next)).toEqual([
      'Shown: 1 of 3. With the call that begins “Fix”, send {"next": true}.',
      'Shown: 2 of 3. With the call that begins “Test”, send {"next": true}.',
      'Shown: 3 of 3, the last one.',
      'Shown: all 3 done.',
      'There is no list. Send the whole one: {"steps": [...], "done": 2}.',
    ])
  })
  it('takes a new list, however much of it is done', () => {
    const steps = ['Look', 'Fix']
    expect(answers({ steps, done: 1 }, { steps, done: 9 }, { steps, done: -1 }).map((it) => it.slice(0, 14))).toEqual([
      'Shown: 2 of 2,',
      'Shown: all 2 d',
      'Shown: 1 of 2.',
    ])
  })
  it('keeps the list when a call makes no sense', () => {
    const wrong = [{}, null, { steps: [] }, { steps: ['Look', ' '] }, { steps: 'Look' }, { next: 'yes' }]
    for (const input of wrong) {
      const [, said, after] = answers({ steps: ['Look', 'Fix'] }, input, { next: true })
      expect(said).toMatch(/^Nothing changed/)
      expect(after).toBe('Shown: 2 of 2, the last one.')
    }
  })
})

describe('what is left of the plan', () => {
  const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime()
  const now = at(26, 2, 10)
  const limit = (percent: number, model: string | null = null, period = 'Week', resetsAt: number | null = at(28, 12)) =>
    ({ period, model, percent, resetsAt }) satisfies UsageLimit
  const [WAITS, GOES_ON] = [
    'If a limit stops this chat, it waits for the user.',
    'If a limit stops this chat, it goes on by itself, unless that resets in more than 12 hours.',
  ]

  it('tells each limit, what is nearly used up, and what a limit does to the chat', () => {
    const lines = [
      'Now Sat, 26 Dec 2026, 02:10.',
      'Week: 67% used, resets Mon, 28 Dec 2026, 12:00 (in 2 days).',
      'Week, only Fable: 91% used, resets Mon, 28 Dec 2026, 12:00 (in 2 days).',
      'Little is left for Fable: start nothing big with it, and leave what you began so that it can be picked up.',
    ]
    const limits = [limit(67), limit(91, 'Fable')]
    expect(planText(limits, 'off', now)).toBe([...lines, WAITS].join('\n'))
    expect(planText(limits, 'hours', now)).toBe([...lines, GOES_ON].join('\n'))
    expect(planText(limits, 'always', now)).toMatch(/\nIf a limit stops this chat, it goes on by itself\.$/)
  })
  it('says nothing of a little at 90%, and names all that it is so of', () => {
    const little = (...limits: ReadonlyArray<UsageLimit>) =>
      planText(limits, 'off', now)
        .split('\n')
        .filter((line) => line.startsWith('Little'))
    const rest = 'and leave what you began so that it can be picked up.'
    expect(little(limit(90), limit(12, null, '5 hours'))).toEqual([])
    expect(little(limit(90.4), limit(97, null, '5 hours'))).toEqual([
      `Little is left of the week and of the 5 hours: start nothing big, ${rest}`,
    ])
    // Then no model is an exception.
    expect(little(limit(93), limit(97, 'Fable'))).toEqual([`Little is left of the week: start nothing big, ${rest}`])
  })
  it('tells how full a limit was when the run began, but not what the run took', () => {
    const run = (...limits: ReadonlyArray<UsageLimit>) => ({ at: at(25, 9, 30), limits })
    const lines = (limits: ReadonlyArray<UsageLimit>, began: ReturnType<typeof run> | null) =>
      planText(limits, 'off', now, began).split('\n').slice(1, -1)
    const week = 'Week: 58% used, resets Mon, 28 Dec 2026, 12:00 (in 2 days).'
    const others = 'Other chats and apps use the same plan.'
    expect(lines([limit(58)], run(limit(40)))).toEqual([
      week,
      'It was 40% when this run began, Fri, 25 Dec 2026, 09:30.',
      others,
    ])
    // The date can come out a little different each time.
    expect(lines([limit(58)], run(limit(56, null, 'Week', at(28, 12) + 999)))).toHaveLength(3)
    expect(lines([limit(58)], run(limit(57)))).toEqual([week])
    expect(lines([limit(58)], null)).toEqual([week])
    // It began again in between, or nobody can tell.
    expect(lines([limit(58)], run(limit(40, null, 'Week', at(25, 12))))).toEqual([week])
    expect(lines([limit(58, null, 'Week', null)], run(limit(40, null, 'Week', null)))).toEqual(['Week: 58% used.'])
    // Of another limit it says nothing.
    expect(lines([limit(58)], run(limit(40, 'Fable'), limit(40, null, '5 hours')))).toEqual([week])
  })
  it('leaves out what isn’t known', () => {
    expect(planText([limit(5, null, 'Week', null)], 'off', now)).toContain('\nWeek: 5% used.\n')
    const none = 'Now Sat, 26 Dec 2026, 02:10.\nNo plan limit is known for this account.'
    expect(planText([], 'hours', now)).toBe(none)
    // Nobody knows what was used since.
    expect(planText([limit(95, null, '5 hours', now - 1)], 'hours', now)).toBe(none)
  })
})

describe('the tools of the app', () => {
  const layerOn = (dir: string, drivers = fakeDriver.layer) =>
    agentTools.pipe(
      Layer.provideMerge(Layer.mergeAll(Examples.layer, FollowUps.layer, Lookouts.layer, SetAsides.layer)),
      Layer.provideMerge(Threads.layer),
      Layer.provideMerge(appTools()),
      Layer.provideMerge(Preferences.layer),
      Layer.provide(pretending(dir, drivers)),
      Layer.provide(Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
      Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
      Layer.fresh,
    )
  const folder = Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'app-tools-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  type Usage = ReturnType<ProviderDriver['usage']>
  const withUsage = (change: (usage: Usage) => Usage) =>
    Layer.effect(
      Drivers,
      Effect.map(Drivers, (drivers) => ({
        ...drivers,
        claude: { ...drivers.claude, usage: (home: Home) => change(drivers.claude.usage(home)) },
      })),
    ).pipe(Layer.provide(fakeDriver.layer))
  const until = Effect.fnUntraced(function* (id: ThreadId, tag: ThreadState['_tag']) {
    yield* (yield* Threads).workspace.pipe(
      Stream.takeUntil(({ threads }) => threads.find((thread) => thread.id === id)?.state._tag === tag),
      Stream.runDrain,
    )
  })
  const lastSaid = Effect.fnUntraced(function* (id: ThreadId) {
    const content = (yield* (yield* Threads).peek(id))?.items.at(-1)?.content
    return content?._tag === 'AgentMessage' ? content.text : ''
  })
  const kept = Effect.gen(function* () {
    return Option.getOrThrow(yield* Stream.runHead((yield* FollowUps).all)).map(({ text }) => text)
  })

  it('takes a time or minutes from now', () => {
    const now = new Date('2026-12-24T19:37:20').getTime()
    const at = new Date('2026-12-24T22:37').getTime()
    expect(timeOf({ at: '2026-12-24T22:37' }, now)).toBe(at)
    expect(timeOf({ minutes: 180 }, now)).toBe(at + 20_000)
    expect(timeOf({ at: '', minutes: 1 }, now)).toBe(now + 60_000)
    for (const input of [{}, { at: '2026-12-24' }, { minutes: 0 }, { minutes: 1e99 }, { minutes: '5' }])
      expect(timeOf(input, now)).toMatch(/^Error: give minutes from now/)
    expect(timeOf({ at: '2026-12-24T22:37', minutes: 5 }, now)).toBe('Error: give at or minutes, not both.')
    expect(timeOf({ at: '2026-12-24T19:00' }, now)).toBe('Error: that has passed. It is 2026-12-24T19:37 now.')
  })
  it('says how long that is', () => {
    const minutes = [0.2, 59, 60, 179.8, 200, 47 * 60, 49 * 60, 6.4 * 24 * 60]
    expect(minutes.map((some) => distance(some * 60_000))).toEqual([
      ...['1 min', '59 min', '1 h', '3 h', '3 h 20 min', '47 h', '2 days', '6 days'],
    ])
  })

  effectIt.live('is asked for by the app itself, also with full access', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        yield* threads.setPermission(id, 'full')
        const ask = Effect.fnUntraced(function* (text: string, answer: Answer) {
          yield* threads.sendTurn(id, text)
          yield* until(id, 'AwaitingApproval')
          const [approval] = (yield* threads.peek(id))?.approvals ?? []
          if (approval?._tag !== 'Action') return assert.fail('no question')
          yield* threads.respond(id, approval.id, answer)
          yield* until(id, 'Idle')
          return approval
        })

        const { detail, options, reason, title } = yield* ask('remind 2099-12-31T09:30 Look at the run', 'accept')
        const alone = 'Claude decides about commands then. A push or merge waits for you.'
        assert.deepStrictEqual([detail, reason, options], ['Look at the run', alone, ['accept', 'decline']])
        assert.match(title, /^Follow up .*31.*09:30/)
        assert.deepStrictEqual(yield* kept, ['Look at the run'])
        assert.include(yield* lastSaid(id), '2099-12-31T09:30')
        assert.include(yield* lastSaid(id), 'a push or merge waits')

        const second = yield* ask('remind 2099-12-30T09:30 Another', 'decline')
        assert.match(second.reason ?? '', /waits for you\.\nReplaces the one of .*: Look at the run$/)
        assert.deepStrictEqual(yield* kept, ['Look at the run'])
        assert.include(yield* lastSaid(id), 'said no')

        yield* ask('remind 2099-12-30T09:30 Another', { _tag: 'Refusal', because: 'At 10, please.' })
        assert.deepStrictEqual(yield* kept, ['Look at the run'])
        assert.include(yield* lastSaid(id), 'said: At 10, please.')

        const inThreeHours = yield* ask('remind 180 Look again', 'decline')
        assert.match(inThreeHours.title, /^Follow up .* \(in 3 h\)\?$/)

        yield* threads.setPermission(id, 'ask')
        const third = yield* ask('remind 2099-12-30T09:30 Another', 'accept')
        assert.match(third.reason ?? '', /^Replaces the one of/)
        assert.notInclude(yield* lastSaid(id), 'Full access')
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('says when Claude’s sign-in may end before it, until the user has signed in again', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      let endsAt = new Date('2099-12-31T17:04').getTime()
      const drivers = Layer.effect(
        Drivers,
        Effect.map(Drivers, (all) => ({
          ...all,
          claude: { ...all.claude, status: () => Effect.sync(() => ({ _tag: 'SignedIn', as: null, endsAt }) as const) },
        })),
      ).pipe(Layer.provide(fakeDriver.layer))
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
        const reasonFor = Effect.fnUntraced(function* (at: string) {
          yield* threads.sendTurn(id, `remind ${at} Look at the run`)
          yield* until(id, 'AwaitingApproval')
          const [approval] = (yield* threads.peek(id))?.approvals ?? []
          if (approval?._tag !== 'Action') return assert.fail('no question')
          yield* threads.respond(id, approval.id, 'decline')
          yield* until(id, 'Idle')
          return approval.reason ?? ''
        })
        assert.match(
          yield* reasonFor('2099-12-30T09:30'),
          /Claude’s sign-in may end before that, by .*31 Dec.* at the latest\./,
        )
        assert.notInclude(yield* reasonFor('2099-12-27T09:30'), 'sign-in')
        endsAt += 30 * 24 * 3_600_000
        assert.notInclude(yield* reasonFor('2099-12-30T09:30'), 'sign-in')
      }).pipe(Effect.provide(layerOn(dir, drivers)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('never replaces one that the user wasn’t told of', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        const at = new Date('2099-12-31T09:30').getTime()
        yield* threads.sendTurn(id, 'remind 2099-12-31T09:30 The agent’s')
        yield* until(id, 'AwaitingApproval')
        yield* followUps.save({ threadId: id, at, text: 'The user’s' })
        const [approval] = (yield* threads.peek(id))?.approvals ?? []
        if (!approval) return assert.fail('no question')
        yield* threads.respond(id, approval.id, 'accept')
        yield* until(id, 'Idle')
        assert.include(yield* lastSaid(id), 'Error: The follow-up of this chat changed meanwhile.')
        assert.deepStrictEqual(yield* kept, ['The user’s'])

        // Two at once, that both were to be the first.
        yield* followUps.remove(id)
        const wanted = { threadId: id, at, text: 'one' }
        const results = yield* Effect.all(
          [wanted, { ...wanted, text: 'two' }].map((one) => Effect.exit(followUps.save(one, { replaces: null }))),
          { concurrency: 2 },
        )
        assert.deepStrictEqual(
          results.map(({ _tag }) => _tag),
          ['Success', 'Failure'],
        )
        assert.deepStrictEqual(yield* kept, ['one'])
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('runs a script only after the yes, also with full access, and keeps none that fails', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const [lookouts, store, threads] = [yield* Lookouts, yield* Store, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        yield* threads.configureThread(id, CLAUDE, UNSET)
        yield* threads.setPermission(id, 'full')
        const set = Effect.map(Stream.runHead(lookouts.all), (all) => Option.getOrThrow(all)[0] ?? null)
        const ask = Effect.fnUntraced(function* (text: string, answer: Answer) {
          yield* threads.sendTurn(id, text)
          yield* until(id, 'AwaitingApproval')
          const [approval] = (yield* threads.peek(id))?.approvals ?? []
          if (approval?._tag !== 'Action') return assert.fail('no question')
          assert.isFalse(existsSync(join(dir, 'ran')))
          yield* threads.respond(id, approval.id, answer)
          yield* until(id, 'Idle')
          return approval
        })

        const no = yield* ask('watch 120 touch ran', 'decline')
        assert.deepStrictEqual([no.title, no.detail], ['Keep an eye on “What is left” every 2 h?', 'touch ran'])
        assert.match(no.reason ?? '', /^The app runs this now, next .* \(in 2 h\), and so on\. It won’t ask again/)
        assert.isFalse(existsSync(join(dir, 'ran')))
        assert.isNull(yield* set)

        for (const broken of ['x=$(cat missing)\nprintf "$x"', 'cat missing | sort']) {
          yield* ask(`watch 120 ${broken}`, 'accept')
          assert.match(yield* lastSaid(id), /^Error: nothing was set, as it couldn’t look: cat: missing: No such file/)
          assert.isNull(yield* set)
        }

        yield* ask("watch 120 printf 'web-1\\teu\\nweb-2\\n'", 'accept')
        assert.match(yield* lastSaid(id), /^It looked: 2 left\..* tells the user, not you.*\nweb-1\teu\nweb-2/s)
        const { pace, rows } = (yield* set) ?? assert.fail('nothing was set')
        assert.deepStrictEqual([pace._tag, rows.map(({ name }) => name)], ['Every', ['web-1', 'web-2']])

        const other = yield* ask('watch 2099-12-31T09:30 true', 'accept')
        assert.strictEqual(other.title, 'Look at “What is left” again?')
        assert.match(other.reason ?? '', /\nReplaces “What is left”\.$/)
        assert.strictEqual((yield* set)?.pace._tag, 'Once')

        yield* store.saveNeverRule({ id: NeverRuleId.make('r'), projectId, command: 'kubectl', instead: '' })
        yield* threads.sendTurn(id, 'watch 120 x=$(kubectl get pods)')
        yield* until(id, 'Idle')
        assert.include(yield* lastSaid(id), 'never run “kubectl”')
        for (const [text, error] of [
          ['watch 4 true', 'from 5 to 1440'],
          ['watch soon true', 'give minutes'],
        ] as const) {
          yield* threads.sendTurn(id, text)
          yield* until(id, 'Idle')
          assert.include(yield* lastSaid(id), error)
        }

        // As after a schedule: nobody is there to agree.
        yield* threads.sendTurn(id, 'watch 120 touch ran', [], 'later', undefined, undefined, { worksApart: false })
        yield* until(id, 'Idle')
        assert.match(yield* lastSaid(id), /^Error: the user was not asked/)
        assert.strictEqual((yield* set)?.script, 'true')
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('sets things aside for the user, at most five in a chat, also over a restart', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const listed = Effect.map(
        Effect.flatMap(SetAsides, ({ all }) => Stream.runHead(all)),
        (all) => Option.getOrThrow(all).map(({ isShown, text, title }) => [title, text, isShown]),
      )
      const id = yield* Effect.gen(function* () {
        const [asides, threads] = [yield* SetAsides, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        const access = yield* (yield* AppTools).admit(id, 'codex', true)
        if (!access) return assert.fail('no tools')
        const set = (title: unknown, text?: string) =>
          Effect.promise((signal) => fakeDriver.callTool(access, 'set_aside', { title, text }, signal))
        for (const name of ['a', 'b', 'c', 'd', 'e']) assert.match(yield* set(name, `${name}.ts:1`), /^Set aside/)
        assert.match(yield* set('f', 'f.ts:1'), /^Error: this chat has five.*“a”, “b”, “c”, “d”, “e”/)
        assert.match(yield* set(' ', 'x'), /^Error: title is empty/)
        yield* asides.noteShown(id, ['a', 'b'])
        assert.match(yield* set('a', 'a.ts:2\u200b'), /^Set aside/)
        assert.match(yield* set(' b\n', 'b.ts:1'), /^Set aside/)
        assert.match(yield* set('c'), /^“c” is no longer set aside/)
        assert.match(yield* set('c', ' '), /^Error: nothing/)
        return id
      }).pipe(Effect.provide(layerOn(dir)))
      yield* Effect.gen(function* () {
        const [asides, threads] = [yield* SetAsides, yield* Threads]
        assert.deepStrictEqual(yield* listed, [
          // The new text is yet to be seen.
          ['a', 'a.ts:2\\u{200b}', false],
          ['b', 'b.ts:1', true],
          ['d', 'd.ts:1', false],
          ['e', 'e.ts:1', false],
        ])
        // The user decided about another text than the one that is there by now.
        yield* asides.remove({ threadId: id, title: 'd', text: 'old' })
        yield* asides.remove({ threadId: id, title: 'e', text: 'e.ts:1' })
        assert.lengthOf(yield* listed, 3)
        const [first] = Option.getOrThrow(yield* Stream.runHead(asides.all))
        // Also once the chat has gone to another one.
        assert.strictEqual(first?.projectId, (yield* threads.findThread(id)).projectId)
        yield* threads.deleteThread(id)
      }).pipe(Effect.provide(layerOn(dir)))
      assert.deepStrictEqual(yield* Effect.provide(listed, layerOn(dir)), [])
    }).pipe(Effect.scoped),
  )

  effectIt.live('sets a thing aside for the project that its file is in', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const git = (cwd: string, ...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { cwd, stdio: 'ignore' })
      const repo = (name: string) => {
        const path = join(dir, name)
        mkdirSync(join(path, 'src'), { recursive: true })
        git(path, 'init', '-qb', 'main')
        git(path, 'commit', '-q', '--allow-empty', '-m', 'First')
        return path
      }
      const [shop, till, other] = [repo('shop'), repo('till'), repo('other')]
      const [part, tree] = [repo('shop/vendor/part'), join(dir, 'till-beep')]
      git(till, 'worktree', 'add', '-q', '-b', 'beep', tree)
      mkdirSync(join(dir, 'notes'))
      mkdirSync(join(till, 'web'))
      yield* Effect.gen(function* () {
        const [asides, threads] = [yield* SetAsides, yield* Threads]
        const [inShop, inTill, inWeb, inNotes] = [
          yield* threads.addProject(shop),
          yield* threads.addProject(till),
          yield* threads.addProject(join(till, 'web')),
          yield* threads.addProject(join(dir, 'notes')),
        ]
        const placed = Effect.fnUntraced(function* (chatIn: string, path?: string) {
          const { id } = yield* threads.createThread(ProjectId.make(chatIn))
          const access = yield* (yield* AppTools).admit(id, 'codex', true)
          if (!access) return assert.fail('no tools')
          const input = { title: 'a', text: 'b', path }
          const said = yield* Effect.promise((signal) => fakeDriver.callTool(access, 'set_aside', input, signal))
          assert.match(said, /^Set aside/)
          const all = Option.getOrThrow(yield* Stream.runHead(asides.all))
          return all.find(({ threadId }) => threadId === id)?.projectId
        })
        assert.strictEqual(yield* placed(inShop.id), inShop.id)
        assert.strictEqual(yield* placed(inShop.id, 'src/pay.ts'), inShop.id)
        assert.strictEqual(yield* placed(inShop.id, join(part, 'a.ts')), inShop.id)
        // The file needn't be there.
        assert.strictEqual(yield* placed(inShop.id, join(till, 'test/beep.test.ts')), inTill.id)
        assert.strictEqual(yield* placed(inShop.id, '../till/src/beep.ts'), inTill.id)
        assert.strictEqual(yield* placed(inShop.id, join(tree, 'src/beep.ts')), inTill.id)
        assert.strictEqual(yield* placed(inShop.id, join(till, 'web/a.ts')), inWeb.id)
        assert.strictEqual(yield* placed(inShop.id, join(dir, 'notes/a.md')), inNotes.id)
        // One repo for both, so the chat's own will do.
        assert.strictEqual(yield* placed(inWeb.id, join(till, 'src/beep.ts')), inWeb.id)
        // The app has no project there.
        assert.isNull(yield* placed(inShop.id, join(other, 'src/a.ts')))
        // It names no place.
        assert.strictEqual(yield* placed(inShop.id, '/src/pay.ts'), inShop.id)
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('has a list of steps for each Claude, and none for Codex', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const { admit } = yield* AppTools
        const id = ThreadId.make('t')
        const offered = Effect.fnUntraced(function* (provider: Provider) {
          const access = yield* admit(id, provider)
          if (!access) return assert.fail('no tools')
          const { result } = yield* Effect.promise(async () => {
            const headers = { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' }
            const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
            return (await fetch(access.url, { method: 'POST', headers, body })).json()
          })
          return result.tools.map(({ name }: { name: string }) => name)
        })
        assert.deepStrictEqual(yield* offered('claude'), [
          'follow_up',
          'keep_checking',
          'before_and_now',
          'plan_left',
          'steps',
        ])
        assert.deepStrictEqual(yield* offered('codex'), ['follow_up', 'keep_checking', 'before_and_now', 'plan_left'])
        // A model on this computer has no plan.
        assert.deepStrictEqual(yield* offered('local'), ['follow_up', 'keep_checking', 'before_and_now'])

        const [one, two] = [yield* admit(id, 'claude'), yield* admit(id, 'claude')]
        if (!one || !two) return assert.fail('no tools')
        const call = (access: typeof one, input: object) =>
          Effect.promise((signal) => fakeDriver.callTool(access, 'steps', input, signal))
        assert.match(yield* call(one, { steps: ['Look', 'Fix'] }), /^Shown: 1 of 2\./)
        assert.match(yield* call(two, { next: true }), /^There is no list/)
        assert.match(yield* call(one, { next: true }), /^Shown: 2 of 2,/)
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('tells what is left of the plan from one reading a minute, and whether the chat would go on', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      let readings = 0
      const counting = withUsage((usage) =>
        Effect.suspend(() => {
          readings++
          return usage
        }),
      )
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id: projectId } = yield* threads.addProject(dir)
        const ids = [(yield* threads.createThread(projectId)).id, (yield* threads.createThread(projectId)).id]
        const ask = Effect.fnUntraced(function* (id: ThreadId | undefined) {
          const access = yield* (yield* AppTools).admit(id ?? assert.fail(), 'claude')
          if (!access) return assert.fail('no tools')
          return yield* Effect.promise((signal) => fakeDriver.callTool(access, 'plan_left', {}, signal))
        })
        for (const id of ids) yield* threads.configureThread(id, CLAUDE, UNSET)
        const answers = yield* Effect.forEach(ids, ask, { concurrency: 2 })
        assert.strictEqual(readings, 1)
        for (const answer of answers) {
          assert.include(answer, '\n5 hours: 80% used, resets ')
          assert.include(answer, '\nLittle is left for Fable: ')
          assert.include(answer, 'it waits for the user.')
        }
        const care = yield* makeCareStore
        const going = { since: 0, until: Date.now() + 3_600_000, isGiven: false, hasWaited: false, tries: 0 }
        yield* care.save(ids[0] ?? assert.fail(), { going: { ...going, empty: 0, next: { _tag: 'AfterTurn' } } })
        assert.include(yield* ask(ids[0]), 'it goes on by itself')
        assert.include(yield* ask(ids[1]), 'it waits for the user.')
        yield* (yield* Preferences).set({ limits: { goOn: true, always: true } })
        assert.include(yield* ask(ids[1]), 'it goes on by itself.')
        assert.strictEqual(readings, 1)
      }).pipe(Effect.provide(layerOn(dir, counting)))
    }).pipe(Effect.scoped),
  )

  effectIt.live(
    'knows how full the plan was at the user’s last message, also after a round of Keep going and a restart',
    () =>
      Effect.gen(function* () {
        const dir = yield* folder
        const resetsAt = Date.now() + 48 * 3_600_000
        let percent = 40
        const plan = withUsage(() =>
          Effect.sync(() => ({ limits: [{ period: 'Week', model: null, percent, resetsAt }], allowed: true })),
        )
        const during = <A, E, R extends Layer.Success<ReturnType<typeof layerOn>> | Scope.Scope>(
          work: Effect.Effect<A, E, R>,
        ) => work.pipe(Effect.provide(layerOn(dir, plan)), Effect.scoped)
        const ask = Effect.fnUntraced(function* (id: ThreadId) {
          const access = yield* (yield* AppTools).admit(id, 'claude')
          if (!access) return assert.fail('no tools')
          return yield* Effect.promise((signal) => fakeDriver.callTool(access, 'plan_left', {}, signal))
        })
        const say = Effect.fnUntraced(function* (id: ThreadId, text: string, by?: Errand) {
          yield* (yield* Threads).sendTurn(id, text, [], by)
          yield* until(id, 'Idle')
        })
        /** The reading comes beside the turn. */
        const isKnown = Effect.fnUntraced(function* (id: ThreadId, before: number) {
          const { runOf } = yield* Store
          yield* Effect.repeat(Effect.delay(runOf(id), '20 millis'), {
            until: (run) => run?.limits[0]?.percent === before,
          })
        })
        const id = yield* during(
          Effect.gen(function* () {
            const threads = yield* Threads
            const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
            yield* threads.configureThread(id, CLAUDE, UNSET)
            yield* say(id, 'hello')
            yield* isKnown(id, 40)
            percent = 50
            yield* say(id, 'on you go', 'keepGoing')
            yield* say(id, GO_ON.text)
            return id
          }),
        )
        percent = 58
        yield* during(
          Effect.gen(function* () {
            assert.match(
              yield* ask(id),
              /\nWeek: 58% used.*\nIt was 40% when this run began, .*\.\nOther chats and apps/,
            )
            yield* (yield* Threads).configureThread(id, AccountId.make('codex'), UNSET)
            assert.notInclude(yield* ask(id), 'this run began')
            yield* (yield* Threads).configureThread(id, CLAUDE, UNSET)
            yield* say(id, 'something else')
            yield* isKnown(id, 58)
          }),
        )
        percent = 70
        const answer = yield* during(ask(id))
        assert.include(answer, 'It was 58% when this run began')
      }).pipe(Effect.scoped),
  )

  effectIt.live('says to go on as before when the plan can’t be read', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const broken = withUsage(() => Effect.fail(new ProviderError({ message: 'It broke.' })))
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
        yield* threads.configureThread(id, CLAUDE, UNSET)
        const access = yield* (yield* AppTools).admit(id, 'claude')
        if (!access) return assert.fail('no tools')
        const answer = yield* Effect.promise((signal) => fakeDriver.callTool(access, 'plan_left', {}, signal))
        assert.strictEqual(answer, 'Error: nobody knows now how much of the plan is left. Go on as before.')
      }).pipe(Effect.provide(layerOn(dir, broken)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('says so when the user can’t be asked any more', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        const access = yield* (yield* AppTools).admit(id, 'claude')
        if (!access) return assert.fail('no tools')
        const answer = yield* Effect.promise((signal) =>
          fakeDriver.callTool(access, 'follow_up', { at: '2099-12-31T09:30', message: 'Look' }, signal),
        )
        assert.match(answer, /^Error: the user was not asked/)
        assert.deepStrictEqual(yield* kept, [])
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('needs a time to come and something to say, and asks nothing otherwise', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        for (const [text, error] of [
          ['remind 2099-12-31 Look', 'give minutes from now'],
          ['remind soon Look', 'give minutes from now'],
          ['remind 2099-12-31T09:30', 'message is empty'],
          ['remind 2020-12-31T09:30 Look', 'has passed'],
        ] as const) {
          yield* threads.sendTurn(id, text)
          yield* until(id, 'Idle')
          assert.include(yield* lastSaid(id), error)
        }
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )

  effectIt.live('stops asking when the turn is stopped', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { id: projectId } = yield* threads.addProject(dir)
        const { id } = yield* threads.createThread(projectId)
        yield* threads.sendTurn(id, 'remind 2099-12-31T09:30 Look')
        yield* until(id, 'AwaitingApproval')
        yield* threads.interrupt(id)
        yield* until(id, 'Idle')
        assert.deepStrictEqual((yield* threads.peek(id))?.approvals, [])
        assert.deepStrictEqual(yield* kept, [])
      }).pipe(Effect.provide(layerOn(dir)))
    }).pipe(Effect.scoped),
  )
})
