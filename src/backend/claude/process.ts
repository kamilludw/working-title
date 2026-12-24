import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Options } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect, Schedule, Scope } from 'effect'
import { AgentProcesses, signalGroup } from '../AgentProcesses.ts'

type Spawn = NonNullable<Options['spawnClaudeCodeProcess']>

/** How a session starts Claude and ends one that no longer answers. */
export interface Launcher {
  readonly spawn: Spawn
  /** Call after `spawn`, which the SDK runs synchronously. */
  readonly track: Effect.Effect<void>
  readonly kill: Effect.Effect<void>
  readonly children: Effect.Effect<ReadonlySet<number> | null>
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
  const processes = yield* AgentProcesses
  const scope = yield* Effect.scope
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
    track: Effect.suspend(() =>
      child?.pid === undefined ? Effect.void : Effect.provideService(processes.track(child.pid), Scope.Scope, scope),
    ),
    kill,
    children: Effect.suspend(() => (child?.pid === undefined ? Effect.succeed(null) : processes.childrenOf(child.pid))),
    lastError: () => lastError,
  } satisfies Launcher
})
