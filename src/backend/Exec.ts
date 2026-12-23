import { execFile } from 'node:child_process'
import { Context, Effect, Layer } from 'effect'
import { Rejected } from '../shared/rejected.ts'
import { LoginEnv } from './LoginEnv.ts'

export interface Output {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}
export interface ExecOptions {
  readonly cwd: string
  readonly input?: string
  readonly env?: Readonly<Record<string, string>>
  /** In milliseconds. 30 seconds unless said otherwise. */
  readonly timeout?: number
}

const MAX_OUTPUT = 64 * 1024 * 1024

/** Runs the user's own command line tools, as their login shell would find them. Interrupting it stops the tool. */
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
      const env = yield* LoginEnv
      return Exec.of({
        run: (command, args, { cwd, env: extra, input, timeout = 30_000 }) =>
          Effect.callback<Output, Rejected>((resume) => {
            const child = execFile(
              command,
              args,
              { cwd, env: { ...env, ...extra }, timeout, maxBuffer: MAX_OUTPUT, encoding: 'utf8' },
              (error, stdout, stderr) => {
                if (!error) return resume(Effect.succeed({ code: 0, stdout, stderr }))
                if (typeof error.code === 'number') return resume(Effect.succeed({ code: error.code, stdout, stderr }))
                const why =
                  error.code === 'ENOENT'
                    ? 'could not be started. Is it installed, and is the folder still there?'
                    : error.killed
                      ? 'took too long or said too much, and was stopped.'
                      : `failed: ${error.message}`
                resume(new Rejected({ message: `${command} ${why}` }))
              },
            )
            // It may end without reading everything.
            child.stdin?.on('error', () => {})
            child.stdin?.end(input ?? '')
            return Effect.sync(() => child.kill())
          }),
      })
    }),
  )
}
