import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Cache, Context, Deferred, Effect, Layer, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { isFromFork } from './worktrees/head.ts'

export type Env = Readonly<Record<string, string>>
/** To put on top of another. Undefined is for a variable that has to go. */
export type EnvChange = Readonly<Record<string, string | undefined>>

/** What this app, `pnpm dev` or the terminal that started it added to the environment. */
export const isLeftover = (name: string) =>
  /^(ELECTRON_|HEARTHSIDE_|npm_|NODE_ENV|TERM|INIT_CWD$|SHLVL$|OLDPWD$)/.test(name)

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
 * What the user's shell has in a folder on top of `LoginEnv`, such as the Node that its `.nvmrc` names. For commands of
 * the project. Of the agents only Claude gets it, and only the `PATH`, for its commands. Git does without.
 */
export const FolderEnv = Context.Reference<(folder: string) => Effect.Effect<EnvChange>>(
  'hearthside/backend/FolderEnv',
  {
    defaultValue: () => () => Effect.succeed({}),
  },
)

const ENVRC = '.envrc'
const VERSIONS = ['.nvmrc', '.node-version', '.tool-versions', 'mise.toml', '.mise.toml', ENVRC]
/** nvm takes its default when a shell starts, and looks for the file only when told to, or by a hook that users add. */
const USE_NVM = 'command -v nvm >/dev/null && nvm use >/dev/null 2>&1; '
const changedAt = (path: string) =>
  stat(path).then(
    ({ mtimeMs }) => mtimeMs,
    () => null,
  )
/** When the files that a login shell reads as it starts last changed. Not those that they read themselves. */
const startupAt = async ({ HOME = '', ZDOTDIR = HOME }: Env) => {
  const zsh = ['.zshenv', '.zprofile', '.zshrc', '.zlogin'].map((name) => join(ZDOTDIR, name))
  // Also .zshenv: ZDOTDIR is usually set there.
  const home = ['.zshenv', '.bash_profile', '.bash_login', '.profile', '.bashrc'].map((name) => join(HOME, name))
  return (await Promise.all([...zsh, ...home].map(changedAt))).join()
}
/** The files that choose versions or variables for a folder, up to the top of its repo, and when they changed. */
const chosenIn = async (folder: string, home: string | undefined) => {
  const found: Array<{ readonly name: string; readonly stamp: string }> = []
  for (let at = folder; at !== home && at !== dirname(at); at = dirname(at)) {
    for (const name of VERSIONS) {
      const time = await changedAt(join(at, name))
      if (time !== null) found.push({ name, stamp: `${join(at, name)} ${time}` })
    }
    if ((await changedAt(join(at, '.git'))) === null) continue
    // A stranger's must choose nothing by itself.
    return (await isFromFork(at)) ? [] : found
  }
  return found
}
/** `direnv export json`: null is for a variable that has to go. */
const parseExport = (json: string): EnvChange =>
  json.trim() === ''
    ? {}
    : Object.fromEntries(
        Object.entries<string | null>(JSON.parse(json)).map(([name, value]) => [name, value ?? undefined]),
      )

/**
 * The environment of the user's login shell. Apps opened from Finder don't inherit it, notably `PATH`. It can take
 * seconds to get, so whoever needs it waits, and nobody else. Not for ever: on a busy Mac it may come later than `wait`,
 * and is then for whoever asks after that. A shell that fails, or takes longer than `limit`, is asked again when
 * somebody needs it, once per `limit` at most.
 *
 * After a change of its startup files it is asked again in the background. Until it answers, the old answer counts, and
 * if it fails until the next change. They are looked at once per `rest` at most, when somebody needs the environment.
 */
export class LoginEnv extends Context.Service<LoginEnv, Effect.Effect<Env>>()('hearthside/backend/LoginEnv') {
  static readonly layerWith = ({
    limit,
    rest = 5_000,
    wait,
  }: {
    readonly limit: number
    readonly rest?: number
    readonly wait: number
  }) =>
    Layer.effectContext(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const scope = yield* Effect.scope
        const own = Object.fromEntries(
          Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
        )
        const script = `printf ${MARK}; /usr/bin/env -0; printf ${MARK}`
        /** What a program prints, until `isEnough`. */
        const outputOf = (
          file: string,
          args: ReadonlyArray<string>,
          options: { readonly env: Env; readonly cwd?: string },
          isEnough: (text: string) => boolean = () => false,
        ) =>
          spawner
            .spawn(
              ChildProcess.make(file, args, {
                ...options,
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
                  Stream.takeUntil(isEnough),
                  Stream.runLast,
                ),
              ),
              Effect.map(Option.getOrElse(() => '')),
              Effect.scoped,
            )
        const askShell = (cwd?: string, first = '') =>
          outputOf(
            own.SHELL ?? '/bin/zsh',
            ['-ilc', first + script],
            { env: own, ...(cwd !== undefined && { cwd }) },
            // Not until the output ends: a background job in a startup file can hold it open.
            (text) => text.split(MARK).length > 2,
          ).pipe(
            Effect.map(parseEnv),
            Effect.filterOrFail(
              (env) => env !== null,
              () => 'it told no environment',
            ),
          )
        let told: Env | null = null
        /** `startupAt` for what was told, or for the last try since. */
        let toldAt = ''
        let isAsking = false
        let hasFailed = false
        let askedAt = Number.NEGATIVE_INFINITY
        /** Nobody waits for more than the first answer, or every use of git would with a shell that hangs. */
        const waited = yield* Deferred.make<void>()
        const read = Effect.gen(function* () {
          const before = told ?? own
          // First, or a change during the question would be missed.
          const now = yield* Effect.promise(() => startupAt(before))
          if (told && now === toldAt) return
          toldAt = now
          const env = { ...own, ...(yield* askShell()) }
          if (env.ZDOTDIR !== before.ZDOTDIR) toldAt = yield* Effect.promise(() => startupAt(env))
          // Their shells read the same files.
          if (told) yield* Cache.invalidateAll(shells)
          told = env
        }).pipe(
          Effect.timeout(limit),
          Effect.catch((error) => {
            hasFailed = told === null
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
          if (isAsking || Date.now() - askedAt < (told ? rest : limit)) return Effect.void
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

        /** By folder and what is chosen there. Not for ever: the user may install the version that is missing. */
        const shells = yield* Cache.make({
          capacity: 100,
          timeToLive: '10 minutes',
          lookup: (key: string) =>
            askShell(key.split('\0')[0], /\/\.nvmrc \S+(\0|$)/.test(key) ? USE_NVM : '').pipe(
              Effect.timeout(wait),
              // A shell passes on what it was started with. What the folder chooses is different from that.
              Effect.map(
                (env): Env =>
                  Object.fromEntries(
                    Object.entries(env).filter(([name, value]) => !isLeftover(name) || own[name] !== value),
                  ),
              ),
              Effect.catch((error) =>
                Effect.as(Effect.logWarning('could not read the environment of a folder', error), null),
              ),
            ),
        })
        /** When an `.envrc` took too long, to not wait for it each time. It may be quick once its tools are there. */
        const slow = new Map<string, number>()
        const folderEnv = Effect.fnUntraced(function* (folder: string) {
          const chosen = yield* Effect.promise(() => chosenIn(folder, own.HOME))
          if (chosen.length === 0) return {}
          const key = [folder, ...chosen.map(({ stamp }) => stamp)].join('\0')
          const env = yield* Cache.get(shells, key)
          if (env === null) return {}
          if (!chosen.some(({ name }) => name === ENVRC)) return env
          if (Date.now() - (slow.get(key) ?? Number.NEGATIVE_INFINITY) < limit) return env
          // Shells only do this before a prompt. It runs no file that the user hasn't allowed.
          const more = yield* outputOf('direnv', ['export', 'json'], { env: { ...own, ...env }, cwd: folder }).pipe(
            Effect.flatMap((json) => Effect.try(() => parseExport(json))),
            Effect.timeout(wait / 2),
            Effect.catchTag('TimeoutError', () => {
              slow.set(key, Date.now())
              return Effect.as(Effect.logWarning('direnv took too long'), {})
            }),
            // Most have no direnv.
            Effect.orElseSucceed(() => ({})),
          )
          return { ...env, ...more }
        })
        return Context.make(LoginEnv, login).pipe(
          Context.add(FolderEnv, folderEnv),
          Context.add(
            ShellAnswer,
            Effect.sync(() => (told ? 'given' : hasFailed ? 'failed' : 'awaited')),
          ),
        )
      }),
    )
  static readonly layer = LoginEnv.layerWith({ wait: 8_000, limit: 60_000 })
}
