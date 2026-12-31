import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer, Schedule, Stream } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import { AppTools } from '../src/backend/appTools/access.ts'
import { layer as appTools } from '../src/backend/appTools/layer.ts'
import * as CodexDriver from '../src/backend/codex/CodexDriver.ts'
import { catalogOf, findRuntime } from '../src/backend/codex/localModels.ts'
import type { Cut, ProviderEvent, Session, SessionConfig } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, QueuedId, ThreadId, UNSET } from '../src/shared/domain.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'

interface Seen {
  readonly url: string
  readonly login: string | undefined
  readonly model: unknown
  readonly body: string
}

/** Answers like a runtime, once `ready` says so. */
const runtime = (
  answers: Readonly<Record<string, unknown>>,
  ready = Promise.resolve(),
  /** What its model does. */
  does = (_: string): object => ({
    type: 'message',
    role: 'assistant',
    id: 'm',
    content: [{ type: 'output_text', text: 'Hi from here' }],
  }),
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const seen: Array<Seen> = []
      const server = createServer(async (request, response) => {
        const body = (await request.toArray()).join('')
        const { headers, url = '' } = request
        if (request.method === 'POST')
          seen.push({ url, login: headers.authorization, model: body && JSON.parse(body).model, body })
        if (url === '/v1/responses') {
          await ready
          const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
          for (const event of [
            { type: 'response.created', response: { id: 'r' } },
            { type: 'response.output_item.done', item: does(body) },
            { type: 'response.completed', response: { id: 'r', usage } },
          ])
            response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          return response.end()
        }
        const answer = answers[url]
        response.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? {}))
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      return { server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
    }),
    ({ server }) => Effect.promise(() => new Promise((done) => server.close(done).closeAllConnections())),
  )
const list = (...ids: ReadonlyArray<string>) => ({ '/v1/models': { data: ids.map((id) => ({ id })) } })
/** As Splash's documentation has it. `models` has no sizes. */
const splashes = {
  '/v1/models': {
    models: [{ slug: 'qwen4' }, { slug: 'flint' }],
    data: [
      {
        ...{ id: 'qwen4', owned_by: 'splash', context_length: 262_144 },
        reasoning: { thinks: true, efforts: ['low', 'high', 'xhigh'], default: 'high', off: true },
      },
      {
        ...{ id: 'flint', owned_by: 'splash', context_length: 131_072 },
        reasoning: { thinks: null, efforts: [], default: null, off: true },
      },
    ],
  },
}

describe('findRuntime', () => {
  it.live('takes the first runtime with a model that can chat, and what a loaded one takes in', () =>
    Effect.gen(function* () {
      const ollama = yield* runtime({ ...list('nomic-embed-text'), '/ps': { models: [] } })
      const studio = yield* runtime({
        ...list('qwen/a', 'text-embedding-b', 'c'),
        '/ps': { data: [{ id: 'c' }, { id: 'qwen/a', loaded_context_length: 65_536 }] },
      })
      const [one, two] = [ollama, studio].map(({ url }, index) => ({ name: `R${index}`, url, context: '/ps' }))
      if (!one || !two) return
      const off = { name: 'Off', url: 'http://127.0.0.1:9', context: '/ps' }
      assert.deepStrictEqual(yield* findRuntime([off, one, two]), {
        name: 'R1',
        url: studio.url,
        models: ['qwen/a', 'c'].map((id) => ({ id, efforts: [], defaultEffort: null })),
        context: 65_536,
      })
      assert.strictEqual((yield* findRuntime([{ ...two, context: '/none' }])).context, 32_768)
      assert.match((yield* Effect.flip(findRuntime([off]))).message, /^No local models found/)
      assert.match((yield* Effect.flip(findRuntime([off, one]))).message, /^R0 has no models/)
    }).pipe(Effect.scoped),
  )

  it.live('takes Splash by what its models say of themselves, and passes over another program on its port', () =>
    Effect.gen(function* () {
      const splash = yield* runtime(splashes)
      const other = yield* runtime({ '/v1/models': { data: [{ id: 'x', owned_by: 'vllm', context_length: 8_192 }] } })
      const at = (url: string) => ({ name: 'Splash', url, context: '/v1/models', owner: 'splash' })
      const found = yield* findRuntime([at(other.url), at(splash.url)])
      assert.deepStrictEqual(found, {
        name: 'Splash',
        url: splash.url,
        models: [
          { id: 'qwen4', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' },
          { id: 'flint', efforts: [], defaultEffort: null },
        ],
        context: 131_072,
      })
      const { defaults, models } = catalogOf(found)
      assert.deepStrictEqual([defaults.model, defaults.effort], ['qwen4', null])
      assert.deepInclude(models[0], { efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' })
      const { message } = yield* Effect.flip(findRuntime([at(other.url)]))
      assert.strictEqual(message, 'No local models found. Start Ollama, LM Studio or Splash, then try again.')
      const ollama = yield* runtime({ ...list('a'), '/ps': { models: [] } })
      const first = yield* findRuntime([{ name: 'Ollama', url: ollama.url, context: '/ps' }, at(splash.url)])
      assert.strictEqual(first.name, 'Ollama')
    }).pipe(Effect.scoped),
  )
})

const CHATGPT = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'

/** The real Codex, in a home of its own, with a made-up runtime. */
const codexWith = (url: string, more = {}, config = '') =>
  Effect.gen(function* () {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'local-')))
    const before = process.env.HOME
    process.env.HOME = dir
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.env.HOME = before
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }),
    )
    const home = join(dir, 'local')
    mkdirSync(home)
    // Or else it downloads OpenAI's list of plugins now and then, which takes a minute.
    writeFileSync(join(home, 'config.toml'), `${config}[features]\nplugins = false\n`)
    const env = Layer.succeed(LoginEnv, Effect.succeed({ PATH: '/usr/bin:/bin', HOME: dir }))
    const services = yield* Layer.build(
      AgentProcesses.layer(join(dir, 'agents')).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Exec.layer),
        Layer.provideMerge(env),
      ),
    )
    const driver = yield* Effect.provide(
      CodexDriver.make(findRuntime([{ name: 'Fake', url, context: '/ps', ...more }])),
      services,
    )
    const start = (resume: string | null, more: Partial<SessionConfig> = {}) =>
      Effect.provide(
        driver.start({
          cwd: dir,
          whose: 'own' as const,
          home,
          resume,
          title: 'Mend it',
          permission: 'ask',
          grants: [],
          tools: null,
          ...more,
        }),
        services,
      )
    return {
      dir,
      models: driver.models(dir, home),
      session: start(null),
      start,
      copyUpTo: (cut: Cut) => driver.copyUpTo(cut, dir, home),
    }
  })

describe.skipIf(!existsSync(CHATGPT))('the real Codex', () => {
  it.live(
    'works with a local model, without a login',
    () =>
      Effect.gen(function* () {
        const { seen, url } = yield* runtime(list('small:1', 'big:2'))
        const codex = yield* codexWith(url)
        const { defaults, models } = yield* codex.models
        assert.deepStrictEqual([defaults.model, ...models.map(({ id }) => id)], ['small:1', 'small:1', 'big:2'])
        const session = yield* codex.session
        for (const model of [null, 'big:2']) {
          yield* session.sendTurn('hello', { ...UNSET, model }, [])
          const events = yield* session.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
            Stream.runCollect,
          )
          assert.include(JSON.stringify(events), 'Hi from here')
          assert.notInclude(JSON.stringify(events), '"Notice"')
          const used = events.find(({ _tag }) => _tag === 'ContextUsed')
          assert.isBelow(used?._tag === 'ContextUsed' ? (used.context?.size ?? 0) : 0, 32_769)
        }
        assert.deepStrictEqual(
          seen.map(({ login, model, url }) => [url, login, model]),
          [
            ['/v1/responses', undefined, 'small:1'],
            ['/v1/responses', undefined, 'big:2'],
          ],
        )
      }).pipe(Effect.scoped),
    120_000,
  )

  it.live(
    'tells a local model how long to think: what was chosen, or else its own default',
    () =>
      Effect.gen(function* () {
        const { seen, url } = yield* runtime(splashes)
        // Which is for OpenAI's models.
        const config = 'model_reasoning_effort = "medium"\n'
        const session = yield* (yield* codexWith(url, { context: '/v1/models', owner: 'splash' }, config)).session
        for (const [model, effort, planning] of [
          [null, null, false],
          ['qwen4', 'xhigh', false],
          ['qwen4', null, true],
          ['qwen4', 'low', false],
        ] as const) {
          yield* session.sendTurn('hello', { ...UNSET, model, effort }, [], [], planning)
          yield* session.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
            Stream.runDrain,
          )
        }
        assert.deepStrictEqual(
          seen.map(({ body }) => JSON.parse(body).reasoning?.effort),
          ['high', 'xhigh', 'high', 'low'],
        )
      }).pipe(Effect.scoped),
    120_000,
  )

  it.live(
    'is refused what the user said never to run, also in subagents, for as long as they say so',
    () =>
      Effect.gen(function* () {
        const call = (name: string, input: object, more = {}) => {
          const id = randomUUID()
          return { type: 'function_call', id, call_id: id, name, arguments: JSON.stringify(input), ...more }
        }
        const { seen, url } = yield* runtime(list('small:1'), Promise.resolve(), (body) => {
          const said: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text?: string }> }> =
            JSON.parse(body).input
          const last = said.at(-1)
          const text = last?.content?.at(-1)?.text ?? ''
          if (text === 'delegate') return call('spawn_agent', { message: 'run' }, { namespace: 'multi_agent_v1' })
          if (text === 'run') return call('exec_command', { cmd: 'touch made; pnpm run format' })
          return { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'Done' }] }
        })
        const codex = yield* codexWith(url)
        const made = join(codex.dir, 'made')
        const rule = { id: NeverRuleId.make('r'), projectId: null, command: 'pnpm format', instead: 'Leave it.' }
        let rules = [rule]
        const neverRules = Effect.sync(() => rules)
        const app = yield* Layer.build(appTools())
        const tools = yield* Effect.gen(function* () {
          const { admit, serve } = yield* AppTools
          serve(
            () => [],
            () => async () => ({ content: [], isError: false }),
          )
          return yield* admit(ThreadId.make('t'), 'local')
        }).pipe(Effect.provide(app))
        const why = 'rule: never run “pnpm format”. Instead: Leave it. Nothing in this line ran.'
        /** What became of it, and every event of the turn. */
        const turn = Effect.fnUntraced(function* (session: Session, text: string) {
          yield* session.sendTurn(text, UNSET, [])
          const events = yield* session.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded' || _tag === 'ApprovalRequested'),
            Stream.runCollect,
          )
          assert.isEmpty(events.filter(({ _tag }) => _tag === 'ApprovalRequested'))
          return events
        })
        const steps = (events: ReadonlyArray<ProviderEvent>) =>
          events.flatMap((event) =>
            event._tag === 'ItemUpdated' && event.item.content._tag === 'Command' && event.item.status !== 'running'
              ? [{ status: event.item.status, output: event.item.content.output }]
              : [],
          )
        const refused = [{ status: 'declined', output: `Your ${why}` }]

        for (const permission of ['ask', 'edit', 'full'] as const) {
          const session = yield* codex.start(null, { permission, neverRules, tools })
          assert.deepStrictEqual(steps(yield* turn(session, 'run')), refused, permission)
          assert.include(seen.at(-1)?.body, `The user’s ${why}`)
        }
        const id = yield* Effect.gen(function* () {
          const session = yield* codex.start(null, { permission: 'full', neverRules, tools })
          const delegated = JSON.stringify(yield* turn(session, 'delegate'))
          assert.include(delegated, '"steps":["touch made; pnpm run format"]')
          return session.providerThreadId
        }).pipe(Effect.scoped)
        const session = yield* codex.start(id, { permission: 'full', neverRules, tools })
        assert.deepStrictEqual(steps(yield* turn(session, 'run')), refused)
        assert.isFalse(existsSync(made))
        rules = []
        assert.strictEqual(steps(yield* turn(session, 'run'))[0]?.status, 'failed')
        assert.isTrue(existsSync(made))

        // Without the app's server, or when that doesn't answer, nothing can hold it to them.
        rules = [rule]
        for (const access of [null, tools && { ...tools, token: 'wrong' }]) {
          const free = yield* codex.start(null, { permission: 'full', neverRules, tools: access })
          const says = (yield* turn(free, 'run')).flatMap((event) => (event._tag === 'Notice' ? [event.text] : []))
          assert.include(says, 'This chat’s agent can’t be held to the commands that you said never to run.')
        }
      }).pipe(Effect.scoped),
    240_000,
  )

  it.live(
    'goes on with one subagent after the other was stopped with its command',
    () =>
      Effect.gen(function* () {
        const call = (name: string, input: object, more = {}) => {
          const id = randomUUID()
          return { type: 'function_call', id, call_id: id, name, arguments: JSON.stringify(input), ...more }
        }
        const { url } = yield* runtime(list('small:1'), Promise.resolve(), (body) => {
          const input: ReadonlyArray<{ type: string; output?: unknown; content?: ReadonlyArray<{ text?: string }> }> =
            JSON.parse(body).input
          const from = input.findLastIndex(({ content }) => /^(delegate|long|short)$/.test(content?.at(-1)?.text ?? ''))
          const text = input[from]?.content?.at(-1)?.text
          const outputs = input.slice(from + 1).filter(({ type }) => type === 'function_call_output')
          const agent = (name: string, input: object) => call(name, input, { namespace: 'multi_agent_v1' })
          if (text === 'delegate' && outputs.length < 2)
            return agent('spawn_agent', { message: outputs.length === 0 ? 'long' : 'short' })
          if (text === 'delegate' && outputs.length === 2)
            return agent('wait_agent', {
              targets: [JSON.parse(String(outputs[1]?.output)).agent_id],
              timeout_ms: 60_000,
            })
          if (text === 'long' && outputs.length === 0)
            return call('exec_command', { cmd: 'sleep 40; touch never', yield_time_ms: 30_000 })
          if (text === 'short' && outputs.length === 0)
            return call('exec_command', { cmd: 'sleep 5; touch short', yield_time_ms: 30_000 })
          return {
            type: 'message',
            role: 'assistant',
            id: 'm',
            content: [{ type: 'output_text', text: `${text} done` }],
          }
        })
        const codex = yield* codexWith(url)
        const session = yield* codex.start(null, { permission: 'full' })
        yield* session.sendTurn('delegate', UNSET, [])
        const events: Array<ProviderEvent> = []
        yield* session.events.pipe(
          Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
          Stream.runForEach((event) =>
            Effect.suspend(() => {
              events.push(event)
              if (event._tag !== 'ItemUpdated' || event.item.content._tag !== 'Subagent') return Effect.void
              const { steps, task } = event.item.content
              return event.item.status === 'running' && steps[0]?.startsWith('sleep 40')
                ? Effect.asVoid(Effect.forkScoped(Effect.delay(session.stopTask(task ?? ''), '1 second')))
                : Effect.void
            }),
          ),
        )
        const ends = events.flatMap((event) =>
          event._tag === 'ItemUpdated' && event.item.content._tag === 'Subagent' && event.item.status !== 'running'
            ? [[event.item.content.prompt, event.item.status, event.item.content.result]]
            : [],
        )
        assert.deepStrictEqual(ends, [
          ['long', 'interrupted', ''],
          ['short', 'completed', 'short done'],
        ])
        assert.include(JSON.stringify(events), 'delegate done')
        assert.isTrue(existsSync(join(codex.dir, 'short')))
      }).pipe(Effect.scoped),
    120_000,
  )

  it.live(
    'goes on with the copy of a conversation with a local model',
    () =>
      Effect.gen(function* () {
        const { seen, url } = yield* runtime(list('small:1'))
        const codex = yield* codexWith(url)
        const say = Effect.fnUntraced(function* (session: Session, text: string) {
          yield* session.sendTurn(text, UNSET, [])
          const events = yield* session.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
            Stream.runCollect,
          )
          return events.flatMap((event) => (event._tag === 'ItemUpdated' ? [event.item.id] : []))[0] ?? null
        })
        const session = yield* codex.session
        yield* say(session, 'the first')
        const reply = yield* say(session, 'the second')
        const { providerThreadId } = session
        const copy = yield* codex.copyUpTo({ providerThreadId, message: ItemId.make('m'), reply })
        assert.notStrictEqual(copy, providerThreadId)
        yield* say(yield* codex.start(copy), 'the third')
        const body = seen.at(-1)?.body ?? ''
        assert.deepStrictEqual(
          ['the first', 'the second', 'the third'].map((text) => body.includes(text)),
          [true, false, true],
        )
      }).pipe(Effect.scoped),
    120_000,
  )

  it.live(
    'reads a message sent during a turn in that turn, once, and says so',
    () =>
      Effect.gen(function* () {
        let answer = () => {}
        const { seen, url } = yield* runtime(list('small:1'), new Promise((done) => (answer = done)))
        const session = yield* (yield* codexWith(url)).session
        yield* session.sendTurn('hello', UNSET, [])
        const id = QueuedId.make('second-thought')
        const turn = yield* Effect.forkScoped(
          session.events.pipe(
            Stream.takeUntil(({ _tag }) => _tag === 'TurnEnded'),
            Stream.runCollect,
          ),
        )
        // The turn has to begin first.
        yield* session.steer(id, 'And be brief', []).pipe(Effect.retry(Schedule.spaced('50 millis')))
        answer()
        const events = yield* Fiber.join(turn)
        assert.deepStrictEqual(
          events.filter(({ _tag }) => _tag === 'Steered'),
          [{ _tag: 'Steered', id }],
        )
        assert.deepStrictEqual(
          seen.map(({ body }) => body.split('And be brief').length - 1),
          [0, 1],
        )
      }).pipe(Effect.scoped),
    120_000,
  )
})
