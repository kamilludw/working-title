import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import { queryOptions } from '../src/backend/claude/config.ts'
import type { Launcher } from '../src/backend/claude/process.ts'
import type { SharedContext } from '../src/backend/SharedContext.ts'

export const CONTEXT: SharedContext = {
  instructions: 'Shared instructions',
  skillsDir: '/fixture/skills',
  memoryDir: '/fixture/memory',
  memoryIndex: '',
  mcpServers: {},
}
export const OPTIONS = {
  ...queryOptions({
    cwd: '/',
    context: CONTEXT,
    bridge: '/fixture/bridge',
    mcpServers: {},
    permission: 'ask',
    grants: [],
    tools: null,
  }),
  pathToClaudeCodeExecutable: '/claude',
}

export type Json = Record<string, unknown>
type Request = Json & { readonly subtype: string }
export type Line = Json & { readonly type: string; readonly request_id?: string; readonly request?: Request }

/** A Claude process whose side of the conversation the test plays. */
export const fakeClaude = (onLine: (line: Line, say: (...lines: ReadonlyArray<object>) => void) => void) => {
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
      isPending: () => Effect.succeed(false),
      lastError: () => lastError,
    } satisfies Launcher,
  }
}
