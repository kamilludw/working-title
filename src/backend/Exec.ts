import { type ChildProcess, spawn } from 'node:child_process'
import { opendirSync } from 'node:fs'
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises'
import { Context, Effect, Layer } from 'effect'
import { Rejected } from '../shared/rejected.ts'
import { signalGroup } from './AgentProcesses.ts'
import { afterAwake } from './awakeTime.ts'
import { type EnvChange, LoginEnv } from './LoginEnv.ts'
import { realGit } from './realGit.ts'
import { unreadable } from './unreadable.ts'

export interface Output {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}
export interface ExecOptions {
  readonly cwd: string
  readonly input?: string
  readonly env?: EnvChange
  /** `latin1` gives a character for each byte of `stdout`, for what may not be text. */
  readonly encoding?: 'utf8' | 'latin1'
  /** In milliseconds, while the Mac is awake. 30 seconds unless said otherwise. */
  readonly timeout?: number
  /** Gets what it prints as it comes, both kinds, for tools that take long. */
  readonly onOutput?: (text: string) => void
  /** Ends what it leaves running too, unless that left its process group. */
  readonly leavesNothing?: boolean
}

const MAX_OUTPUT = 64 * 1024 * 1024
/** How long a tool may take to stop when asked, in milliseconds. */
const GRACE = 3_000
/** How long the output must be quiet once a tool has ended, and how long that may take, in milliseconds. */
const QUIET = 300
const LONGEST = 2_000

/** A tool can't start in a folder that may not be read, and the system's error then names the tool. */
const whyNotRead = (folder: string) => {
  try {
    opendirSync(folder).closeSync()
    return null
  } catch (error) {
    return unreadable(error, 'folder')
  }
}

/**
 * Runs the user's own command line tools, as their login shell would find them. Interrupting it stops the tool and
 * all it started, and waits until they are gone. What a tool leaves running when it ends by itself goes on.
 */
export class Exec extends Context.Service<
  Exec,
  {
    /** Only fails when the tool could not run, was too slow or said too much. A failed one has its own `code`. */
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options: ExecOptions,
    ) => Effect.Effect<Output, Rejected>
  }
>()('hearthside/backend/Exec') {
  static readonly layer = Layer.effect(
    Exec,
    Effect.gen(function* () {
      const login = yield* LoginEnv
      return Exec.of({
        run: Effect.fnUntraced(function* (
          command,
          args,
          { cwd, encoding = 'utf8', env: extra, input, leavesNothing = false, onOutput, timeout = 30_000 },
        ) {
          const env = yield* login
          const program = command === 'git' ? realGit(env) : command
          return yield* Effect.callback<Output, Rejected>((resume) => {
            // In a group of its own, so that stopping it also stops what it started, such as a hook's tools.
            // Without pipes when the system is out of them, which is an error below.
            const child: ChildProcess = spawn(program, args, { cwd, env: { ...env, ...extra }, detached: true })
            const output = { stdout: '', stderr: '' }
            let stopped: string | null = null
            const stop = async (why: string) => {
              stopped = why
              // A daemon it left behind may hold on to these.
              child.stdout?.destroy()
              child.stderr?.destroy()
              const { pid } = child
              if (pid === undefined || !signalGroup(pid, 'SIGTERM')) return
              const isGoneWithin = async (time: number) => {
                for (const end = performance.now() + time; performance.now() < end; await sleep(10))
                  if (!signalGroup(pid, 0)) return true
                return false
              }
              if (await isGoneWithin(GRACE)) return
              signalGroup(pid, 'SIGKILL')
              await isGoneWithin(1_000)
            }
            const cancel = afterAwake(timeout, () => stop('took too long'))
            const fail = (why: string) => {
              cancel()
              resume(new Rejected({ message: `${command} ${why}` }))
            }
            const end = (code: number | null, signal: NodeJS.Signals | null) => {
              if (stopped) return fail(`${stopped}, and was stopped.`)
              if (code === null) return fail(`was ended by ${signal}.`)
              cancel()
              resume(Effect.succeed({ code, ...output }))
            }
            for (const name of ['stdout', 'stderr'] as const)
              child[name]?.setEncoding(name === 'stdout' ? encoding : 'utf8').on('data', (text: string) => {
                output[name] += text
                onOutput?.(text)
                if (output[name].length > MAX_OUTPUT && !stopped) stop('said too much')
              })
            child.on('error', (error: NodeJS.ErrnoException) => {
              const why = whyNotRead(cwd)
              if (why) {
                cancel()
                return resume(new Rejected({ message: why }))
              }
              fail(
                error.code === 'ENOENT'
                  ? 'could not be started. Is it installed, and is the folder still there?'
                  : `failed: ${error.message}`,
              )
            })
            let closed = false
            child.on('close', (code, signal) => {
              closed = true
              end(code, signal)
            })
            // What it left running, such as a server, may hold on to its output for ever.
            child.on('exit', async (code, signal) => {
              if (stopped) return
              cancel()
              if (leavesNothing && child.pid !== undefined) signalGroup(child.pid, 'SIGKILL')
              const said = () => output.stdout.length + output.stderr.length
              for (const last = performance.now() + LONGEST; performance.now() < last; ) {
                const before = said()
                await sleep(QUIET)
                // After a busy moment the timer comes before what there is to read.
                await nextTurn()
                if (closed || stopped) return
                if (said() === before) break
              }
              // Still read, or the next thing it prints would end it.
              for (const stream of [child.stdout, child.stderr]) stream?.removeAllListeners('data').resume()
              end(code, signal)
            })
            // It may end without reading everything.
            child.stdin?.on('error', () => {})
            child.stdin?.end(input ?? '')
            return Effect.promise(() => {
              cancel()
              return stop('was not wanted any more')
            })
          })
        }),
      })
    }),
  )
}
