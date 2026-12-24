import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { join } from 'node:path'
import { Context, Effect, Layer, Schema, type Scope } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const Entry = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Int, started: Schema.String, recordedAt: Schema.Number }),
)

/** Start time as `ps` prints it, or '' when there is no such process. Tells a process from a later one with its pid. */
const startTime = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const out = yield* spawner.string(
      ChildProcess.make('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' }, stderr: 'ignore' }),
    )
    return out.trim()
  }).pipe(
    Effect.timeout('5 seconds'),
    Effect.orElseSucceed(() => ''),
  )

/** False when the process group is gone. */
export const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

/** Records running agents on disk, so that agents outliving a crash are killed on the next launch. */
export class AgentProcesses extends Context.Service<
  AgentProcesses,
  {
    readonly track: (pid: number) => Effect.Effect<void, never, Scope.Scope>
    /** What a process has started itself and that still runs. Null when that can't be told. */
    readonly childrenOf: (pid: number) => Effect.Effect<ReadonlySet<number> | null>
  }
>()('hearthside/backend/AgentProcesses') {
  static readonly layer = (dir: string) =>
    Layer.effect(
      AgentProcesses,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const startedAt = (pid: number) =>
          startTime(pid).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

        const sweep = Effect.fnUntraced(function* (file: string) {
          const entry = yield* Effect.promise(() => readFile(file, 'utf8')).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Entry)),
          )
          yield* Effect.promise(() => rm(file, { force: true }))
          const bootedAt = Date.now() - uptime() * 1000
          if (entry.recordedAt < bootedAt) return
          const now = yield* startedAt(entry.pid)
          // An empty `now` with a live group means the agent died but its children did not.
          if (now !== '' && now !== entry.started) return
          if (!signalGroup(entry.pid, 'SIGTERM')) return
          yield* Effect.logWarning(`killed agent ${entry.pid} left over from a previous run`)
          yield* Effect.sleep('2 seconds')
          signalGroup(entry.pid, 'SIGKILL')
        })

        yield* Effect.promise(() => mkdir(dir, { recursive: true }))
        const files = yield* Effect.promise(() => readdir(dir))
        yield* Effect.forEach(
          files,
          (file) =>
            Effect.catchCause(sweep(join(dir, file)), (cause) => Effect.logWarning('orphan sweep failed', cause)),
          { concurrency: 'unbounded', discard: true },
        )

        return AgentProcesses.of({
          childrenOf: (pid) =>
            spawner.string(ChildProcess.make('/bin/ps', ['-Ao', 'pid=,ppid='], { stderr: 'ignore' })).pipe(
              Effect.timeout('5 seconds'),
              Effect.map((out) => {
                const all = out
                  .trim()
                  .split('\n')
                  .map((line) => line.trim().split(/\s+/).map(Number))
                return new Set(all.flatMap(([child, parent]) => (child !== undefined && parent === pid ? [child] : [])))
              }),
              Effect.orElseSucceed(() => null),
            ),
          track: (pid) => {
            const file = join(dir, `${pid}.json`)
            return Effect.acquireRelease(
              Effect.gen(function* () {
                const started = yield* startedAt(pid)
                yield* Effect.promise(() => writeFile(file, JSON.stringify({ pid, started, recordedAt: Date.now() })))
              }),
              () => Effect.promise(() => rm(file, { force: true })),
            )
          },
        })
      }),
    )
}
