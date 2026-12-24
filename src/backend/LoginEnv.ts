import { Context, Effect, Layer, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export type Env = Readonly<Record<string, string>>

const MARK = '__hearthside_env__'

export const parseEnv = (output: string): Env | null => {
  const [, block] = output.split(MARK)
  if (block === undefined) return null
  const entries = block
    .split('\0')
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const)
  return Object.fromEntries(entries.filter(([name]) => name !== ''))
}

/** The variables an agent needs to run as the user. Everything else, such as other tools' keys, stays out. */
const ALLOWED = new Set(
  'PATH HOME USER LOGNAME SHELL TMPDIR LANG TERM SSH_AUTH_SOCK CODEX_HOME CLAUDE_CONFIG_DIR ANTHROPIC_CONFIG_DIR HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy SSL_CERT_FILE NODE_EXTRA_CA_CERTS'.split(
    ' ',
  ),
)
export const isBasic = (name: string) => ALLOWED.has(name) || name.startsWith('LC_')
export const agentEnv = (env: Env, extra: ReadonlyArray<string>): Env =>
  Object.fromEntries(Object.entries(env).filter(([name]) => isBasic(name) || extra.includes(name)))

/**
 * The environment of the user's login shell. Apps opened from Finder don't inherit it, notably `PATH`. It can take
 * seconds to get, so whoever needs it waits, and nobody else.
 */
export class LoginEnv extends Context.Service<LoginEnv, Effect.Effect<Env>>()('hearthside/backend/LoginEnv') {
  static readonly layer = Layer.effect(
    LoginEnv,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const own = Object.fromEntries(
        Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
      )
      const script = `printf ${MARK}; /usr/bin/env -0; printf ${MARK}`
      const output = spawner
        .spawn(
          ChildProcess.make(own.SHELL ?? '/bin/zsh', ['-ilc', script], {
            env: own,
            stdin: 'ignore',
            stderr: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        .pipe(
          Effect.flatMap((handle) =>
            handle.stdout.pipe(
              Stream.decodeText(),
              Stream.scan(
                () => '',
                (text, chunk) => text + chunk,
              ),
              // Not until the output ends: a background job in a startup file can hold it open.
              Stream.takeUntil((text) => text.split(MARK).length > 2),
              Stream.runLast,
            ),
          ),
          Effect.map(Option.getOrElse(() => '')),
          Effect.scoped,
          Effect.timeout('8 seconds'),
        )
      const login = yield* output.pipe(
        Effect.map(parseEnv),
        Effect.catch((error) =>
          Effect.as(Effect.logWarning('could not read the login shell environment', error), null),
        ),
        Effect.map((env): Env => ({ ...own, ...env })),
        Effect.cached,
      )
      yield* Effect.forkScoped(login)
      return login
    }),
  )
}
