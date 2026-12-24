import { constants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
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
  /** Copies inside a desktop app, best first. These paths are undocumented, so they can move. */
  readonly bundled: (env: Env) => Promise<ReadonlyArray<string>>
  readonly install: string
}

export interface AgentCli extends Cli {
  /** The subcommand that signs the user's own login in. */
  readonly signIn: string
}

export const CODEX: AgentCli = {
  name: 'Codex',
  command: 'codex',
  // The build inside ChatGPT.app when v0 was written; every feature we use was checked against it.
  minimum: '0.171.0-alpha.13',
  bundled: async () => ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'],
  install: 'Install the Codex CLI or the ChatGPT desktop app',
  signIn: 'login',
}

export const CLAUDE: AgentCli = {
  name: 'Claude',
  command: 'claude',
  // The first that takes its settings over stdin instead of the command line.
  minimum: '2.1.327',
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
const onPath = (cli: Cli, env: Env) =>
  (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, cli.command))

/** What runs when the user types the command in a terminal. */
export const firstOnPath = Effect.fnUntraced(function* (cli: Cli, env: Env) {
  for (const path of onPath(cli, env)) if (yield* Effect.promise(() => isExecutable(path))) return path
  return null
})

/** The first copy that is new enough: on the login shell's `PATH`, then in the desktop app. And those that aren't. */
export const lookFor = Effect.fn('lookFor')(function* (cli: Cli, env: Env) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const tooOld: Array<Copy> = []
  for (const path of new Set([...onPath(cli, env), ...(yield* Effect.promise(() => cli.bundled(env)))])) {
    if (!(yield* Effect.promise(() => isExecutable(path)))) continue
    const output = yield* spawner
      .string(
        ChildProcess.make(path, ['--version'], {
          env: agentEnv(env, []),
          stderr: 'ignore',
          forceKillAfter: '1 second',
        }),
      )
      .pipe(
        Effect.timeout('10 seconds'),
        Effect.orElseSucceed(() => ''),
      )
    const version = parseVersion(output)
    if (version === null) continue
    if (compareVersions(version, cli.minimum) >= 0) return { found: { path, version } satisfies Copy, tooOld }
    tooOld.push({ path, version })
  }
  return { found: null, tooOld }
})

/** The path of the copy to run. `env` should be the login shell's, so an error says when that isn't there. */
export const locate = Effect.fn('locate')(function* (cli: Cli, env: Env) {
  const answer = yield* yield* ShellAnswer
  const { found, tooOld } = yield* lookFor(cli, env)
  if (found) return found.path
  const { minimum, name } = cli
  if (answer === 'awaited')
    return yield* new ProviderError({
      message: `${name} was not found yet, as your login shell has not answered. Try again in a moment.`,
    })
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
