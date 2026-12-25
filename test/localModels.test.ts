import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import * as CodexDriver from '../src/backend/codex/CodexDriver.ts'
import { findRuntime } from '../src/backend/codex/localModels.ts'
import { LoginEnv } from '../src/backend/LoginEnv.ts'
import { UNSET } from '../src/shared/domain.ts'

interface Seen {
  readonly url: string
  readonly login: string | undefined
  readonly model: unknown
}

/** Answers like a runtime. */
const runtime = (answers: Readonly<Record<string, unknown>>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const seen: Array<Seen> = []
      const server = createServer(async (request, response) => {
        const body = (await request.toArray()).join('')
        const { headers, url = '' } = request
        if (request.method === 'POST')
          seen.push({ url, login: headers.authorization, model: body && JSON.parse(body).model })
        if (url === '/v1/responses') {
          const content = [{ type: 'output_text', text: 'Hi from here' }]
          const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
          for (const event of [
            { type: 'response.created', response: { id: 'r' } },
            { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'm', content } },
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
        models: ['qwen/a', 'c'],
        context: 65_536,
      })
      assert.strictEqual((yield* findRuntime([{ ...two, context: '/none' }])).context, 32_768)
      assert.match((yield* Effect.flip(findRuntime([off]))).message, /^No local models found/)
      assert.match((yield* Effect.flip(findRuntime([off, one]))).message, /^R0 has no models/)
    }).pipe(Effect.scoped),
  )
})

const CHATGPT = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'

describe.skipIf(!existsSync(CHATGPT))('the real Codex', () => {
  it.live(
    'works with a local model, without a login',
    () =>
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
        writeFileSync(join(home, 'config.toml'), '[features]\nplugins = false\n')
        const { seen, url } = yield* runtime(list('small:1', 'big:2'))
        const env = Layer.succeed(LoginEnv, Effect.succeed({ PATH: '/usr/bin:/bin', HOME: dir }))
        yield* Effect.gen(function* () {
          const driver = yield* CodexDriver.make(findRuntime([{ name: 'Fake', url, context: '/ps' }]))
          const { defaults, models } = yield* driver.models(dir, home)
          assert.deepStrictEqual([defaults.model, ...models.map(({ id }) => id)], ['small:1', 'small:1', 'big:2'])
          const session = yield* driver.start({
            cwd: dir,
            home,
            resume: null,
            permission: 'ask',
            grants: [],
            tools: null,
          })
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
        }).pipe(
          Effect.scoped,
          Effect.provide(
            AgentProcesses.layer(join(dir, 'agents')).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(env),
            ),
          ),
        )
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
})
