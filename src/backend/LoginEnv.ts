import { Context, Deferred, Effect, Layer, Option, Stream } from 'effect'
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

/** Whether the login shell has told its environment. Others only get the app's own until then, or when it fails. */
export const ShellAnswer = Context.Reference<Effect.Effect<'awaited' | 'given' | 'failed'>>(
  'hearthside/backend/ShellAnswer',
  { defaultValue: () => Effect.succeed('given') },
)

/**
 * The environment of the user's login shell. Apps opened from Finder don't inherit it, notably `PATH`. It can take
 * seconds to get, so whoever needs it waits, and nobody else. Not for ever: on a busy Mac it may come later than `wait`,
 * and is then for whoever asks after that. A shell that fails, or takes longer than `limit`, is asked again when
 * somebody needs it, once per `limit` at most.
 */
export class LoginEnv extends Context.Service<LoginEnv, Effect.Effect<Env>>()('hearthside/backend/LoginEnv') {
  static readonly layerWith = ({ limit, wait }: { readonly limit: number; readonly wait: number }) =>
    Layer.effectContext(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const scope = yield* Effect.scope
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
            Effect.timeout(limit),
          )
        let told: Env | null = null
        let isAsking = false
        let hasFailed = false
        let askedAt = Number.NEGATIVE_INFINITY
        /** Nobody waits for more than the first answer, or every use of git would with a shell that hangs. */
        const waited = yield* Deferred.make<void>()
        const read = output.pipe(
          Effect.map(parseEnv),
          Effect.filterOrFail(
            (env) => env !== null,
            () => 'it told no environment',
          ),
          Effect.tap((env) => Effect.sync(() => (told = { ...own, ...env }))),
          Effect.catch((error) => {
            hasFailed = true
            return Effect.logWarning('could not read the login shell environment', error)
          }),
          Effect.ensuring(
            Effect.suspend(() => {
              isAsking = false
              return Deferred.succeed(waited, undefined)
            }),
          ),
        )
        const ask = Effect.suspend(() => {
          if (told || isAsking || Date.now() - askedAt < limit) return Effect.void
          isAsking = true
          askedAt = Date.now()
          return Effect.forkIn(read, scope)
        })
        yield* ask
        yield* Effect.forkScoped(Effect.delay(Deferred.succeed(waited, undefined), wait))
        const login = ask.pipe(
          Effect.andThen(Deferred.await(waited)),
          Effect.andThen(Effect.sync((): Env => told ?? own)),
        )
        return Context.make(LoginEnv, login).pipe(
          Context.add(
            ShellAnswer,
            Effect.sync(() => (told ? 'given' : hasFailed ? 'failed' : 'awaited')),
          ),
        )
      }),
    )
  static readonly layer = LoginEnv.layerWith({ wait: 8_000, limit: 60_000 })
}
