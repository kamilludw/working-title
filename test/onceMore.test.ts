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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { AgentProcesses } from '../src/backend/AgentProcesses.ts'
import * as ClaudeDriver from '../src/backend/claude/ClaudeDriver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { LoginEnv } from '../src/backend/LoginEnv.ts'
import { memoryKey } from '../src/backend/SharedContext.ts'
import { ItemId, UNSET } from '../src/shared/domain.ts'

let dir: string
let repo: string
let kept: string
const realHome = process.env.HOME
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'again-')))
  process.env.HOME = join(dir, 'home')
  repo = join(dir, 'repo')
  kept = join(dir, 'account/projects/any')
  for (const path of [process.env.HOME, repo, kept]) mkdirSync(path, { recursive: true })
})
afterEach(() => {
  process.env.HOME = realHome
  rmSync(dir, { recursive: true, force: true })
})

/**
 * A Claude that does as it is told by `plan`: for each start in turn, its calls or what it says. It runs every command
 * and writes every file that isn't refused, and keeps the conversation unless it is told not to.
 */
const STAND_IN = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync, mkdirSync } = require('node:fs')
const { execSync } = require('node:child_process')
const root = __dirname
if (process.argv[2] === '--version') { console.log('2.1.354'); process.exit() }
const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n')
const waiting = new Map()
let hooks, nth
const ask = (request) => new Promise((resolve) => {
  const request_id = 'r' + waiting.size
  waiting.set(request_id, resolve)
  say({ type: 'control_request', request_id, request })
})
const mayRun = async (tool_name, tool_input, tool_use_id) => {
  for (const callback_id of hooks) {
    const input = { hook_event_name: 'PreToolUse', cwd: process.cwd(), tool_name, tool_input, tool_use_id }
    const { response } = await ask({ subtype: 'hook_callback', callback_id, input })
    const { permissionDecision } = response.hookSpecificOutput ?? {}
    if (permissionDecision) return [permissionDecision === 'allow', response.continue !== false]
  }
  return [true, true]
}
const answer = async (message) => {
  const plan = JSON.parse(readFileSync(root + '/plan.json', 'utf8'))
  const said = plan[nth]
  let result = ''
  for (const [at, step] of said.entries()) {
    if (typeof step === 'string') { result = step; continue }
    const [name, input] = step
    const [runs, goesOn] = await mayRun(name, input, 'again-' + at)
    appendFileSync(root + '/calls', name + ' ' + (runs ? 'ran' : 'refused') + '\\n')
    if (runs && name === 'Bash') execSync(input.command)
    if (runs && name === 'Write') writeFileSync(input.file_path, input.content)
    if (!goesOn) break
  }
  if (!process.argv.includes('--no-session-persistence')) appendFileSync(root + '/account/projects/any/left.jsonl', 'x')
  const failed = result.startsWith('Error: ')
  say({ type: 'result', subtype: 'success', is_error: failed, result: result.replace('Error: ', ''), session_id: 's', uuid: 'u' })
}
const read = (line) => {
  const { type, request_id, request, response, message } = JSON.parse(line)
  if (type === 'control_response') return waiting.get(response.request_id)({ response: response.response })
  if (type === 'user') return answer(message)
  if (request?.subtype !== 'initialize') return
  // Three start at once.
  for (nth = 0; ; nth++) try { mkdirSync(root + '/start-' + nth); break } catch {}
  hooks = (request.hooks?.PreToolUse ?? []).flatMap((it) => it.hookCallbackIds)
  appendFileSync(root + '/starts', JSON.stringify({ args: process.argv.slice(2), request }) + '\\n')
  say({ type: 'control_response', response: { subtype: 'success', request_id, response: { commands: [], models: [], account: { tokenSource: 'x' }, settings_applied: true, hooks_applied: true, hook_on_failure_supported: true } } })
}
let rest = ''
process.stdin.on('data', (chunk) => {
  const lines = (rest + chunk).split('\\n')
  rest = lines.pop()
  for (const line of lines) if (line) read(line)
}).on('end', () => process.exit())
`
type Step = string | readonly [name: string, input: object]
const plans = (...plan: ReadonlyArray<ReadonlyArray<Step>>) => {
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan))
  writeFileSync(join(dir, 'claude'), STAND_IN)
  chmodSync(join(dir, 'claude'), 0o755)
}
/** A conversation as Claude Code keeps it, with a message in it that came while Claude worked. */
const keep = () => {
  const entry = (uuid: string, parentUuid: string | null, type: string, message?: object) =>
    JSON.stringify({ uuid, parentUuid, type, ...(message && { message }) })
  const use = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'gh pr create' } })
  const file = join(kept, 'conversation.jsonl')
  writeFileSync(
    file,
    `${[
      entry('asked', null, 'user', { content: 'Open a pull request' }),
      entry('date', 'asked', 'attachment'),
      entry('looks', 'date', 'assistant', { id: 'm1', content: [use('first')] }),
      entry('looked', 'looks', 'user', {
        content: [{ type: 'tool_result', tool_use_id: 'first', content: 'assistant' }],
      }),
      entry('steered', 'looked', 'attachment'),
      entry('says', 'steered', 'assistant', { id: 'm2', content: [{ type: 'text', text: 'Now.' }] }),
      entry('opens', 'says', 'assistant', { id: 'm2', content: [use('second')] }),
      entry('opens too', 'opens', 'assistant', { id: 'm2', content: [use('third')] }),
    ].join('\n')}\n{"type":"assistant","uu`,
  )
  return file
}
const again = (step: string) =>
  Effect.gen(function* () {
    const claude = yield* ClaudeDriver.make(join(dir, 'app'))
    return yield* claude.askAgain({
      ...{ cwd: repo, whose: 'own', home: join(dir, 'account'), grants: [], title: 'Hours', tools: null },
      ...{ providerThreadId: 'conversation', step: ItemId.make(step), settings: { ...UNSET, model: 'haiku' } },
    })
  }).pipe(
    Effect.provide(
      AgentProcesses.layer(join(dir, 'agents')).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Exec.layer),
        Layer.provideMerge(
          Layer.succeed(LoginEnv, Effect.succeed({ PATH: `${dir}:/usr/bin:/bin`, HOME: join(dir, 'home') })),
        ),
      ),
    ),
  )
interface Start {
  readonly args: ReadonlyArray<string>
  readonly request: Readonly<Record<string, unknown>>
}
const linesOf = (name: string) => readFileSync(join(dir, name), 'utf8').trim().split('\n')
const starts = (): ReadonlyArray<Start> => linesOf('starts').map((line) => JSON.parse(line))

describe('a step of Claude’s once more', () => {
  it.live('tells what it does four times, runs none of it, and leaves the conversation as it is', () =>
    Effect.gen(function* () {
      const made = join(repo, 'made')
      plans(
        [
          ['Bash', { command: `touch '${made}'`, description: 'Make it' }],
          ['Bash', { command: `touch '${made}2'` }],
        ],
        [['Write', { file_path: made, content: 'x' }]],
        ['Shall I?\nIt is a draft.'],
        [['mcp__tracker__send', { text: 'hi' }]],
      )
      const file = keep()
      const before = readFileSync(file, 'utf8')
      const did = yield* again('second')
      assert.deepStrictEqual(did[0], { _tag: 'Command', command: `touch '${made}'`, output: '' })
      assert.sameDeepMembers(did.slice(1), [
        { _tag: 'FileChange', changes: [{ path: made, kind: 'update', diff: 'x' }] },
        { _tag: 'AgentMessage', text: 'Shall I?\nIt is a draft.' },
        { _tag: 'Tool', name: 'tracker · send', input: '{\n  "text": "hi"\n}', output: '' },
      ])
      assert.sameMembers(linesOf('calls'), ['Bash refused', 'Write refused', 'mcp__tracker__send refused'])
      assert.deepStrictEqual(readdirSync(repo), [])
      assert.strictEqual(readFileSync(file, 'utf8'), before)
      assert.deepStrictEqual(readdirSync(kept), ['conversation.jsonl'])
      assert.lengthOf(starts(), 4)
    }),
  )

  it.live('goes back to just before the message with the step, with what counts today', () =>
    Effect.gen(function* () {
      plans(...[1, 2, 3, 4].map(() => ['No.']))
      keep()
      const at = (from: number) =>
        starts()
          .slice(from)
          .map(
            ({ args }) =>
              args.find((arg) => arg.startsWith('--resume-session-at'))?.split('=')[1] ??
              args[args.indexOf('--resume-session-at') + 1],
          )
      yield* again('third')
      assert.deepStrictEqual(at(0), ['steered', 'steered', 'steered', 'steered'])
      const [start] = starts()
      const said = JSON.stringify(start)
      for (const part of ['--fork-session', '--no-session-persistence', 'haiku', '"disableAllHooks":true', 'block'])
        assert.include(said, part)
      assert.match(said, /snapshot[^,}]*false/i)
      assert.notInclude(said, 'bypassPermissions')
      assert.match((yield* Effect.flip(again('gone'))).message, /^Claude no longer has this step/)
    }),
  )

  it.live('lets it open a memory first, and nothing else', () =>
    Effect.gen(function* () {
      const memory = join(dir, 'home/.agents/memory', memoryKey(repo))
      mkdirSync(memory, { recursive: true })
      writeFileSync(join(memory, 'drafts.md'), 'Always a draft')
      writeFileSync(join(repo, 'a.md'), '')
      const read = (path: string) => ['Read', { file_path: path }] as const
      const draft = ['Bash', { command: 'gh pr create --draft' }] as const
      plans(
        [read(join(memory, 'drafts.md')), ['ToolSearch', { query: 'pr' }], draft],
        [read(join(repo, 'a.md')), draft],
        [read(join(memory, '../../../../repo/a.md')), draft],
        [draft, read(join(memory, 'drafts.md'))],
      )
      keep()
      const did = yield* again('second')
      assert.deepStrictEqual(did[0], { _tag: 'Command', command: 'gh pr create --draft', output: '' })
      assert.lengthOf(
        did.filter(({ _tag }) => _tag === 'Tool'),
        2,
      )
      const calls = linesOf('calls')
      assert.deepStrictEqual(calls.slice(0, 3), ['Read ran', 'ToolSearch ran', 'Bash refused'])
      assert.sameMembers(calls.slice(3), ['Read refused', 'Read refused', 'Bash refused'])
    }),
  )

  it.live('says why there is no answer', () =>
    Effect.gen(function* () {
      plans(['Error: Your limit is reached.'])
      keep()
      assert.include((yield* Effect.flip(again('second'))).message, 'Your limit is reached.')
      assert.isFalse(existsSync(join(dir, 'start-1')))
      rmSync(join(dir, 'start-0'), { recursive: true })
      plans(['Error: No message found with message.uuid of: steered'])
      assert.match((yield* Effect.flip(again('second'))).message, /^Claude no longer has this step/)
    }),
  )
})
