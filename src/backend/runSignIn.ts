import { Effect, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { SignInStep } from '../shared/domain.ts'
import { AgentProcesses } from './AgentProcesses.ts'
import { ProviderError } from './Driver.ts'
import type { Env } from './LoginEnv.ts'

/**
 * Runs an agent's own sign-in command until it exits. The command opens the browser and waits for it. Its output holds
 * the link and maybe a code, so none of it is logged or put in an error.
 */
export const runSignIn = (
  name: string,
  command: { readonly binary: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Env },
  codes: Stream.Stream<string>,
): Stream.Stream<SignInStep, ProviderError, ChildProcessSpawner.ChildProcessSpawner | AgentProcesses> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const record = yield* (yield* AgentProcesses).recorder
      const failed = () => new ProviderError({ message: `${name} could not sign in. Try again.` })
      const { args, binary, cwd, env } = command
      const child = yield* spawner
        .spawn(ChildProcess.make(binary, args, { cwd, env, killSignal: 'SIGTERM', forceKillAfter: '3 seconds' }))
        .pipe(Effect.mapError(failed))
      yield* record(child.pid)

      let codeSent = false
      yield* codes.pipe(
        Stream.tap(() => Effect.sync(() => (codeSent = true))),
        Stream.map((code) => `${code}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        // A broken pipe means the command ended.
        Effect.ignore,
        Effect.forkScoped,
      )

      const linesOf = (output: typeof child.stdout) => output.pipe(Stream.decodeText(), Stream.splitLines)
      const steps = Stream.merge(
        Stream.map(linesOf(child.stdout), (line) => ({ line, isError: false })),
        Stream.map(linesOf(child.stderr), (line) => ({ line, isError: true })),
      ).pipe(
        Stream.map(({ isError, line }): SignInStep | null => {
          const [url] = /https:\/\/\S+/.exec(line) ?? []
          if (url !== undefined) return { _tag: 'Link', url }
          return isError && codeSent && line.trim() !== '' ? { _tag: 'CodeRejected', reason: line.trim() } : null
        }),
        Stream.filter((step) => step !== null),
        Stream.mapError(failed),
      )
      const ended = child.exitCode.pipe(
        Effect.mapError(failed),
        Effect.flatMap((code) => (code === 0 ? Effect.void : failed())),
      )
      return Stream.concat(steps, Stream.fromEffectDrain(ended))
    }),
  )
