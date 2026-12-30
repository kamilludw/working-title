import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Options } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect, Schedule } from 'effect'
import { AgentProcesses, signalGroup } from '../AgentProcesses.ts'
import { Exec } from '../Exec.ts'
import { writesWithoutPort } from '../terminal/processes.ts'

type Spawn = NonNullable<Options['spawnClaudeCodeProcess']>

/** How a session starts Claude and ends one that no longer answers. */
export interface Launcher {
  readonly spawn: Spawn
  /** Call after `spawn`, which the SDK runs synchronously. */
  readonly track: Effect.Effect<void>
  readonly kill: Effect.Effect<void>
  /** Whether a command that writes to this file runs and is no server. False when nobody can tell. */
  readonly isPending: (output: string) => Effect.Effect<boolean>
  /** The last thing Claude printed to its error output. */
  readonly lastError: () => string
}

/** Lets Claude stop its commands first: those have process groups of their own, so they would outlive a hard kill. */
const stop = (child: ChildProcess) =>
  Effect.gen(function* () {
    const { pid } = child
    if (pid === undefined) return
    if (child.exitCode === null && child.signalCode === null) {
      const exited = Effect.promise(() => once(child, 'exit'))
      signalGroup(pid, 'SIGTERM')
      yield* Effect.ignore(Effect.timeout(exited, '3 seconds'))
    }
    // Until the group is really gone.
    yield* Effect.sync(() => signalGroup(pid, 'SIGKILL')).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), while: (found) => found }),
      Effect.timeout('1 second'),
      Effect.ignore,
    )
  })

/** Runs Claude in a process group of its own, which ends with the scope. */
export const makeLauncher = Effect.gen(function* () {
  const record = yield* (yield* AgentProcesses).recorder
  const exec = yield* Exec
  let child: ChildProcess | null = null
  let lastError = ''
  const kill = Effect.suspend(() => (child ? stop(child) : Effect.void))
  yield* Effect.addFinalizer(() => kill)
  return {
    spawn: ({ args, command, cwd, env }) => {
      const started = spawn(command, args, { cwd, env, detached: true, stdio: 'pipe' })
      started.stderr.setEncoding('utf8').on('data', (text: string) => {
        lastError = text.trim().split('\n').at(-1) || lastError
      })
      child = started
      return started
    },
    track: Effect.suspend(() => (child?.pid === undefined ? Effect.void : record(child.pid))),
    kill,
    // Claude itself has the file of a command open while it waits for it, and its MCP servers may have ports.
    isPending: (output) =>
      Effect.suspend(() => writesWithoutPort(output, child?.pid)).pipe(Effect.provideService(Exec, exec)),
    lastError: () => lastError,
  } satisfies Launcher
})
