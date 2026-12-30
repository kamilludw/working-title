/**
 * Records the replay fixtures: node test/record-claude.ts <claude binary>
 * Claude runs with an isolated home and a fake local model, so no account is used and nothing personal is recorded.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { NodeServices } from '@effect/platform-node'
import { Effect, Layer } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import { openSession } from '../src/backend/claude/ClaudeDriver.ts'
import { queryOptions } from '../src/backend/claude/config.ts'
import { makeLauncher } from '../src/backend/claude/process.ts'
import type { ProviderError, Session } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { parseVersion } from '../src/backend/locate.ts'
import { claudeScenario, runTurn, steerScenario, stopSubagentScenario } from './scenario.ts'

const binary = process.argv[2]
if (!binary) throw new Error('usage: node test/record-claude.ts <claude binary>')
const version = parseVersion(execFileSync(binary, ['--version'], { encoding: 'utf8' }))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-record-')))
const folder = (name: string) => {
  mkdirSync(join(root, name))
  return join(root, name)
}
const [home, cwd, memoryDir, bridge, skillsDir] = [
  folder('home'),
  folder('repo'),
  folder('memory'),
  folder('bridge'),
  folder('skills'),
]
execFileSync('git', ['init', '-q'], { cwd })

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: object }
const text = (value: string): Block => ({ type: 'text', text: value })
const use = (id: string, name: string, input: object): Block => ({ type: 'tool_use', id, name, input })
const run = (id: string) => use(id, 'Bash', { command: 'touch made && echo from-command', description: 'Run it' })
const slow = (id: string) => use(id, 'Bash', { command: 'sleep 20; touch late', description: 'Wait' })
const WORKFLOW = `export const meta = {
  name: 'review-changes',
  description: 'Look at the changes',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
phase('Review')
await parallel([() => agent('fail', { label: 'auth' }), () => agent('run only', { label: 'store' })])
phase('Verify')
await parallel([1, 2].map((n) => () => agent('more', { label: 'finding ' + n })))
`
/** What the fake model answers, step by step. */
const SCRIPTS: Record<string, ReadonlyArray<ReadonlyArray<Block>>> = {
  'run and edit': [
    [run('run-1')],
    [use('write', 'Write', { file_path: join(cwd, 'hello.txt'), content: 'hello\n' })],
    [use('edit', 'Edit', { file_path: join(cwd, 'hello.txt'), old_string: 'hello', new_string: 'goodbye' })],
  ],
  'run only': [[run('run-2')]],
  'run never': [[slow('slow-1')]],
  'run slowly': [[slow('slow-2')]],
  'run long': [[slow('slow-3')]],
  workflow: [[use('flow', 'Workflow', { script: WORKFLOW })]],
  delegate: [
    [use('agent', 'Agent', { description: 'Helper', prompt: 'subagent work', subagent_type: 'general-purpose' })],
  ],
  'subagent work': [[run('run-3')]],
  'delegate and wait': [
    [
      use('waited', 'Agent', {
        description: 'Helper',
        prompt: 'subagent wait',
        subagent_type: 'general-purpose',
        run_in_background: false,
      }),
    ],
  ],
  'delegate twice': [
    [
      use('long', 'Agent', {
        description: 'Long',
        prompt: 'subagent long',
        subagent_type: 'general-purpose',
        run_in_background: false,
        model: 'haiku',
      }),
      use('short', 'Agent', {
        description: 'Short',
        prompt: 'subagent short',
        subagent_type: 'general-purpose',
        run_in_background: false,
      }),
    ],
  ],
  'delegate twice behind': [
    [
      use('long', 'Agent', {
        description: 'Long',
        prompt: 'subagent long',
        subagent_type: 'general-purpose',
        run_in_background: true,
        model: 'haiku',
      }),
      use('short', 'Agent', {
        description: 'Short',
        prompt: 'subagent short',
        subagent_type: 'general-purpose',
        run_in_background: true,
      }),
    ],
  ],
  'subagent long': [[use('long-run', 'Bash', { command: 'sleep 40; touch never', description: 'Wait' })]],
  'subagent short': [[use('short-run', 'Bash', { command: 'sleep 6; touch short', description: 'Wait' })]],
  'subagent wait': [
    [use('nap', 'Bash', { command: 'sleep 6; touch late', description: 'Wait' })],
    [use('look', 'Read', { file_path: join(cwd, 'late') })],
  ],
}

interface Message {
  readonly role: string
  readonly content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>
}
const respond = (res: ServerResponse, model: string, messages: ReadonlyArray<Message>) => {
  const texts = ({ content, role }: Message) =>
    role !== 'user' ? [] : typeof content === 'string' ? [content] : content.map((block) => block.text ?? '')
  const known = [...Object.keys(SCRIPTS), 'hang', 'fail', 'more']
  /** A workflow puts what its agents are told below words of its own. */
  const promptsIn = (message: Message) =>
    texts(message).flatMap((t) => known.find((prompt) => prompt === t.trim().split('\n').at(-1)?.trim()) ?? [])
  const start = messages.findLastIndex((message) => promptsIn(message).length > 0)
  const prompt = messages[start] ? (promptsIn(messages[start]).at(-1) ?? '') : ''
  const steps = messages.slice(start + 1).filter(({ role }) => role === 'assistant').length
  if (prompt === 'fail')
    return res
      .writeHead(400, { 'content-type': 'application/json' })
      .end('{"type":"error","error":{"type":"invalid_request_error","message":"The model refused."}}')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (type: string, data: object = {}) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const usage = { input_tokens: 1, output_tokens: 1 }
  const message = { type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage }
  event('message_start', { message: { id: `msg_${nextMessage++}`, ...message } })
  const blocks =
    prompt === 'hang' ? [text('thinking forever')] : (SCRIPTS[prompt]?.[steps] ?? [text(`Reply to ${prompt}`)])
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'text') {
      event('content_block_start', { index, content_block: text('') })
      event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } })
    } else {
      event('content_block_start', { index, content_block: { ...block, input: {} } })
      const partial_json = JSON.stringify(block.input)
      event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } })
    }
    if (prompt === 'hang') return
    event('content_block_stop', { index })
  }
  const stop_reason = blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
  event('message_delta', { delta: { stop_reason }, usage })
  event('message_stop')
  res.end()
}
let nextMessage = 1
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    if (!/^\/v1\/messages(\?|$)/.test(req.url ?? '')) return res.writeHead(404).end()
    const { messages, model } = JSON.parse(body)
    return respond(res, model, messages)
  })
}).listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))

const options = {
  ...queryOptions({
    cwd,
    context: { instructions: 'Shared instructions', skillsDir, memoryDir, memoryIndex: '', mcpServers: {} },
    bridge,
    mcpServers: {},
    permission: 'ask',
    grants: [],
    tools: null,
  }),
  env: {
    PATH: '/usr/bin:/bin',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    HOME: home,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ANTHROPIC_API_KEY: 'fake',
  },
  pathToClaudeCodeExecutable: binary,
}

const record = Effect.fnUntraced(function* <A>(
  name: string,
  resume: string | null,
  play: (session: Session) => Effect.Effect<A, ProviderError>,
) {
  const log: Array<string> = []
  const launcher = yield* makeLauncher
  const session = yield* openSession(
    options,
    {
      ...launcher,
      spawn: (input) => {
        const child = launcher.spawn(input)
        const [stdin, stdout] = [new PassThrough(), new PassThrough()]
        const tap = (from: NodeJS.ReadableStream, to: NodeJS.WritableStream, mark: string) => {
          let rest = ''
          from.on('data', (chunk) => {
            const lines = (rest + chunk).split('\n')
            rest = lines.pop() ?? ''
            log.push(...lines.map((line) => `${mark} ${line}`))
            to.write(chunk)
          })
          from.on('end', () => to.end())
        }
        tap(stdin, child.stdin, '>')
        tap(child.stdout, stdout, '<')
        return new Proxy(child, {
          get: (target, key) => {
            if (key === 'stdin' || key === 'stdout') return key === 'stdin' ? stdin : stdout
            const value = Reflect.get(target, key)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      },
    },
    resume,
    [],
  )
  /** Long lists that the driver doesn't use. */
  const trim = (line: string) =>
    JSON.stringify(JSON.parse(line), (key, value) =>
      /^(commands|models|agents|tools|slash_commands|skills|plugins|available_output_styles)$/.test(key) ? [] : value,
    )
  const events = yield* play(session)
  // Asked beside the conversation, so when is chance.
  const asides = new Set(
    log.flatMap((line) => {
      const { request, request_id } = JSON.parse(line.slice(2))
      return /^get_(context_usage|task_output)$/.test(request?.subtype) ? [request_id] : []
    }),
  )
  const isAside = (line: string) => {
    const { request_id, response } = JSON.parse(line.slice(2))
    return asides.has(request_id ?? response?.request_id)
  }
  writeFileSync(
    join(import.meta.dirname, 'fixtures', `claude-${version}-${name}.jsonl`),
    `${log
      .filter((line) => !isAside(line))
      .map((line) => line.slice(0, 2) + trim(line.slice(2)))
      .join('\n')
      .replaceAll(root, '/fixture')
      // What Claude calls the folder's own folders.
      .replaceAll(root.replace(/[^\w]|_/g, '-'), '-fixture')}\n`,
  )
  return { id: session.providerThreadId, events }
}, Effect.scoped)

const program = Effect.gen(function* () {
  const { events, id } = yield* record('turns', null, claudeScenario)
  const resumed = yield* record('resume', id, (session) => runTurn(session, 'more', 'decline'))
  const steered = yield* record('steer', null, (session) => steerScenario(session, 'run long'))
  const joined = yield* record('steer-subagent', null, (session) => steerScenario(session, 'delegate and wait'))
  const [waited, behind] = [
    yield* record('stop-subagent', null, (session) => stopSubagentScenario(session, 'delegate twice')),
    yield* record('stop-subagent-behind', null, (session) => stopSubagentScenario(session, 'delegate twice behind')),
  ]
  const workflow = yield* record('workflow', null, (session) => runTurn(session, 'workflow', 'accept'))
  console.log(
    JSON.stringify(
      {
        ...events,
        resumed: resumed.events,
        steered: steered.events,
        joined: joined.events,
        workflow: workflow.events,
        waited: waited.events,
        behind: behind.events,
      },
      null,
      1,
    ),
  )
})
await Effect.runPromise(
  program.pipe(
    Effect.timeout('120 seconds'),
    Effect.provide(
      AgentProcesses.layer(join(root, 'agents')).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
      ),
    ),
  ),
).finally(() => {
  server.close()
  server.closeAllConnections()
  rmSync(root, { recursive: true, force: true })
})
