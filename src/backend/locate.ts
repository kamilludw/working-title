import { constants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { Effect, Fiber, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { PATIENCE } from '../shared/rpc/health.ts'
import { ProviderError } from './Driver.ts'
import { agentEnv, type Env, ShellAnswer } from './LoginEnv.ts'

export const parseVersion = (output: string) => /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(output)?.[0] ?? null

/** Semver precedence: numeric parts first, then a prerelease sorts before its release. */
export const compareVersions = (a: string, b: string): number => {
  const split = (version: string) => {
    const [core = '', ...pre] = version.split('-')
    return { core: core.split('.').map(Number), pre: pre.length ? pre.join('-').split('.') : [] }
  }
  const [x, y] = [split(a), split(b)]
  for (let i = 0; i < 3; i++) {
    const difference = (x.core[i] ?? 0) - (y.core[i] ?? 0)
    if (difference !== 0) return difference
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const [m, n] = [Number(p), Number(q)]
    if (!Number.isNaN(m) && !Number.isNaN(n)) return m - n
    if (Number.isNaN(m) !== Number.isNaN(n)) return Number.isNaN(m) ? 1 : -1
    return p < q ? -1 : 1
  }
  return 0
}

export interface Cli {
  readonly name: string
  readonly command: string
  readonly minimum: string
  /** The newest one that this build was tested with. */
  readonly tested?: string
  /** Copies inside a desktop app, best first. These paths are undocumented, so they can move. */
  readonly bundled: (env: Env) => Promise<ReadonlyArray<string>>
  readonly install: string
}

export interface AgentCli extends Cli {
  readonly tested: string
  /** The subcommand that signs the user's own login in. */
  readonly signIn: string
}

export const CODEX: AgentCli = {
  name: 'Codex',
  command: 'codex',
  // The build inside ChatGPT.app when v0 was written; every feature we use was checked against it.
  minimum: '0.171.0-alpha.13',
  // That of the newest recording in test/fixtures.
  tested: '0.179.0',
  bundled: async () => ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'],
  install: 'Install the Codex CLI or the ChatGPT desktop app',
  signIn: 'login',
}

export const CLAUDE: AgentCli = {
  name: 'Claude',
  command: 'claude',
  // The first that takes its settings over stdin instead of the command line.
  minimum: '2.1.327',
  // The SDK's own.
  tested: '2.1.354',
  bundled: async ({ HOME = '' }) => {
    const root = join(HOME, 'Library/Application Support/Claude/claude-code')
    const list = (dir: string) => readdir(dir).catch(() => [])
    const versions = (await list(root)).filter((name) => parseVersion(name) === name)
    const builds = await Promise.all(
      versions
        .toSorted((a, b) => compareVersions(b, a))
        .map(async (version) => (await list(join(root, version))).map((build) => join(root, version, build))),
    )
    return builds.flat().map((build) => join(build, 'claude.app/Contents/MacOS/claude'))
  },
  install: 'Install Claude Code or the Claude desktop app',
  signIn: 'auth login',
}

interface Copy {
  readonly path: string
  readonly version: string
}

const isExecutable = (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  )
const onPath = (cli: Pick<Cli, 'command'>, env: Env) =>
  (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, cli.command))

/** What runs when the user types the command in a terminal. */
export const firstOnPath = Effect.fnUntraced(function* (cli: Pick<Cli, 'command'>, env: Env) {
  for (const path of onPath(cli, env)) if (yield* Effect.promise(() => isExecutable(path))) return path
  return null
})

/** Of all it printed: a crash of Node's begins with places in the code, and ends with its version. */
const errorIn = (printed: string) => {
  const lines = printed.split('\n').flatMap((line) => line.trim() || [])
  return (lines.find((line) => line.includes(': ')) ?? lines[0] ?? '').slice(0, 300)
}

/** What it says about its version, and otherwise why it says nothing. */
const askVersion = Effect.fnUntraced(function* (path: string, env: Env) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(
    ChildProcess.make(path, ['--version'], { env: agentEnv(env, []), forceKillAfter: '1 second' }),
  )
  const errors = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(child.stderr)))
  const version = parseVersion(yield* Stream.mkString(Stream.decodeText(child.stdout)))
  // Only waited for when needed: something it left running may hold on to it.
  return { version, error: version === null ? errorIn(yield* Fiber.join(errors)) : '' }
}, Effect.scoped)

/** The first copy that is new enough: on the login shell's `PATH`, then in the desktop app. And those before it. */
export const lookFor = Effect.fn('lookFor')(function* (cli: Cli, env: Env) {
  const tooOld: Array<Copy> = []
  /** Those that don't tell their version. `error` is null for one that was too slow. */
  const broken: Array<{ readonly path: string; readonly error: string | null }> = []
  for (const path of new Set([...onPath(cli, env), ...(yield* Effect.promise(() => cli.bundled(env)))])) {
    if (!(yield* Effect.promise(() => isExecutable(path)))) continue
    const answer = yield* askVersion(path, env).pipe(
      Effect.orElseSucceed(() => ({ version: null, error: '' })),
      Effect.timeoutOption(`${PATIENCE} seconds`),
      Effect.map(Option.getOrElse(() => ({ version: null, error: null }))),
    )
    const { error, version } = answer
    if (version === null) broken.push({ path, error })
    else if (compareVersions(version, cli.minimum) < 0) tooOld.push({ path, version })
    else return { found: { path, version } satisfies Copy, tooOld, broken }
  }
  return { found: null, tooOld, broken }
})

const troubleOf = (error: string | null) => {
  if (error === null) return `did not answer within ${PATIENCE} seconds. Try again.`
  return error === '' ? 'does not start.' : `does not start: ${error}`
}

/** The path of the copy to run. `env` should be the login shell's, so an error says when that isn't there. */
export const locate = Effect.fn('locate')(function* (cli: Cli, env: Env) {
  const answer = yield* yield* ShellAnswer
  const { broken, found, tooOld } = yield* lookFor(cli, env)
  if (found) return found.path
  const { minimum, name } = cli
  if (answer === 'awaited')
    return yield* new ProviderError({
      message: `${name} was not found yet, as your login shell has not answered. Try again in a moment.`,
    })
  const [first] = broken
  // Before one that is too old: it is most likely the one that was just updated.
  if (first) return yield* new ProviderError({ message: `${name} at ${first.path} ${troubleOf(first.error)}` })
  if (tooOld.length > 0)
    return yield* new ProviderError({
      message: `${name} is too old: ${tooOld.map(({ path, version }) => `${path} is ${version}`).join(', ')}. Version ${minimum} or newer is needed.`,
    })
  return yield* new ProviderError({
    message:
      answer === 'failed'
        ? `${name} was not found, and your login shell did not tell its PATH. Try again, or see Settings → Health.`
        : `${name} was not found. ${cli.install}, then try again.`,
  })
})
