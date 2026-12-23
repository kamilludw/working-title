/**
 * Records the replay fixtures: node test/record-codex.ts <codex binary>
 * Codex runs with an isolated home and a fake local model, so no account is used and nothing personal is recorded.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { Effect, Layer, Stream } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import { openSession } from '../src/backend/codex/CodexDriver.ts'
import { threadParams } from '../src/backend/codex/config.ts'
import { parseVersion } from '../src/backend/locate.ts'
import { runTurn, scenario } from './scenario.ts'

const binary = process.argv[2]
if (!binary) throw new Error('usage: node test/record-codex.ts <codex binary>')
const version = parseVersion(execFileSync(binary, ['--version'], { encoding: 'utf8' }))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-record-')))
const [home, codexHome, cwd, memoryDir] = ['home', 'codex', 'repo', 'memory'].map((name) => join(root, name)) as [
  string,
  string,
  string,
  string,
]
for (const dir of [home, codexHome, cwd, memoryDir]) mkdirSync(dir)
execFileSync('git', ['init', '-q'], { cwd })

const message = (text: string) => ({
  type: 'message',
  id: 'msg',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations: [] }],
})
const exec = (id: string, args: object) => ({
  type: 'function_call',
  id: `fc_${id}`,
  call_id: id,
  name: 'exec_command',
  arguments: JSON.stringify(args),
})
const escalated = (id: string) =>
  exec(id, {
    cmd: 'echo from-command',
    sandbox_permissions: 'require_escalated',
    justification: 'Needs to leave the sandbox',
  })
const patch = exec('patch', {
  cmd: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch\nEOF",
})

const respond = (
  res: ServerResponse,
  input: ReadonlyArray<{ type: string; role?: string; content?: ReadonlyArray<{ text?: string }> }>,
) => {
  const start = input.findLastIndex((item) => item.role === 'user')
  const text = input[start]?.content?.at(-1)?.text ?? ''
  const calls = input.slice(start).filter((item) => item.type === 'function_call_output').length
  if (text === 'fail')
    return res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"The model refused."}}')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const say = (reply: string) => {
    event('response.output_item.added', { output_index: 0, item: message('') })
    for (const delta of reply.split(/(?<= )/))
      event('response.output_text.delta', { item_id: 'msg', output_index: 0, content_index: 0, delta })
    return message(reply)
  }
  event('response.created', { response: { id: 'r' } })
  if (text === 'hang') {
    event('response.output_item.added', { output_index: 0, item: message('') })
    event('response.output_text.delta', {
      item_id: 'msg',
      output_index: 0,
      content_index: 0,
      delta: 'thinking forever',
    })
    return
  }
  const steps = text === 'run and edit' ? [escalated('run'), patch] : text === 'run only' ? [escalated('run')] : []
  event('response.output_item.done', { output_index: 0, item: steps[calls] ?? say(`Reply to ${text}`) })
  event('response.completed', { response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
  res.end()
}
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () =>
    req.url?.endsWith('/responses') ? respond(res, JSON.parse(body).input) : res.writeHead(404).end(),
  )
}).listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))

writeFileSync(
  join(codexHome, 'config.toml'),
  `model = "fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
)

const record = <A>(name: string, use: (server: AppServer.AppServer) => Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const log: Array<string> = []
    const env = {
      PATH: process.env.PATH ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
      HOME: home,
      CODEX_HOME: codexHome,
    }
    const transport = yield* AppServer.spawnTransport(binary, cwd, env)
    const connected = yield* AppServer.make({
      send: (line) =>
        Effect.andThen(
          Effect.sync(() => log.push(`> ${line}`)),
          transport.send(line),
        ),
      kill: transport.kill,
      lines: transport.lines.pipe(Stream.tap((line) => Effect.sync(() => log.push(`< ${line}`)))),
    })
    const result = yield* use(connected)
    writeFileSync(
      join(import.meta.dirname, 'fixtures', `codex-${version}-${name}.jsonl`),
      `${log.join('\n').replaceAll(root, '/fixture')}\n`,
    )
    return result
  }).pipe(Effect.scoped)

const params = threadParams(
  cwd,
  { instructions: 'Shared instructions', skillsDir: join(home, 'skills'), memoryDir, memoryIndex: '', mcpServers: {} },
  { config: {}, needs: [] },
  'edit',
  [],
)
const program = Effect.gen(function* () {
  const { id, events } = yield* record('turns', (connected) =>
    Effect.gen(function* () {
      const session = yield* openSession(connected, params, null, [])
      return { id: session.providerThreadId, events: yield* scenario(session) }
    }).pipe(Effect.scoped),
  )
  const resumed = yield* record('resume', (connected) =>
    Effect.gen(function* () {
      return yield* runTurn(yield* openSession(connected, params, id, []), 'more', 'decline')
    }).pipe(Effect.scoped),
  )
  console.log(JSON.stringify({ ...events, resumed }, null, 1))
})
await Effect.runPromise(
  program.pipe(
    Effect.timeout('50 seconds'),
    Effect.provide(AgentProcesses.layer(join(root, 'agents')).pipe(Layer.provideMerge(NodeServices.layer))),
  ),
).finally(() => {
  server.close()
  server.closeAllConnections()
  rmSync(root, { recursive: true, force: true })
})
