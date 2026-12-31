import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect, Option, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { VERSION } from '../shared/build.ts'
import { type Health, HealthRpc, type Installed } from '../shared/rpc/health.ts'
import type { Terminal } from '../shared/rpc/terminal.ts'
import { newestDay } from './backup.ts'
import { Exec } from './Exec.ts'
import { problemOf, tryGh } from './github/gh.ts'
import { type Env, LoginEnv, ShellAnswer } from './LoginEnv.ts'
import { installedServers } from './language/known.ts'
import { CLAUDE, type Cli, CODEX, compareVersions, firstOnPath, lookFor } from './locate.ts'
import { Threads } from './Threads.ts'

const tool = (command: string, install: string): Cli => ({
  name: command,
  command,
  minimum: '0.0.0',
  bundled: async () => [],
  install,
})
const GIT = tool('git', 'Run xcode-select --install in a terminal')
const GH = tool('gh', 'Install gh for pull requests')
const NPM = tool('npm', 'Install Node again')

/** With `~` for the home folder, whose name is the user's. */
export const tilde = (path: string, home = homedir()) =>
  path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path

const sizeOf = (path: string) =>
  stat(path).then(
    (it) => it.size,
    () => 0,
  )
const sum = (sizes: ReadonlyArray<number>) => sizes.reduce((all, size) => all + size, 0)
const filesIn = (folder: string, deep: boolean): Promise<ReadonlyArray<string>> =>
  readdir(folder, { withFileTypes: true, recursive: deep }).then(
    (entries: ReadonlyArray<Dirent>) =>
      entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)),
    () => [],
  )
const sizeOfAll = async (files: ReadonlyArray<string>) => sum(await Promise.all(files.map(sizeOf)))

/** What the app's own files take, in bytes. */
export const readSizes = async (dataDir: string) => {
  const data = (await filesIn(dataDir, false)).map((path) => ({ path, name: path.slice(dataDir.length + 1) }))
  const matching = (name: RegExp) => data.flatMap((file) => (name.test(file.name) ? [file.path] : []))
  const backups = matching(/^data\.db\.(\d+|day-[\d-]+)$/)
  return {
    database: await sizeOfAll(matching(/^data\.db(-wal|-shm)?$/)),
    images: await sizeOfAll(await filesIn(join(dataDir, 'images'), true)),
    backups: { count: backups.length, bytes: await sizeOfAll(backups), newest: newestDay(backups) },
  }
}

export const readInstalled = Effect.fn('readInstalled')(function* (cli: Cli, env: Env) {
  const {
    broken: [broken],
    found,
    tooOld: [old],
  } = yield* lookFor(cli, env)
  const install = `${cli.install}.`
  if (found) {
    const { tested } = cli
    const isNewer = tested !== undefined && compareVersions(found.version, tested) > 0
    const { path, version } = found
    return { _tag: 'Found', path: tilde(path), version, ...(isNewer && { tested }) } satisfies Installed
  }
  if (broken)
    return { _tag: 'Broken', path: tilde(broken.path), isSlow: broken.error === null, install } satisfies Installed
  if (old)
    return { _tag: 'TooOld', path: tilde(old.path), version: old.version, minimum: cli.minimum } satisfies Installed
  return { _tag: 'Missing', install } satisfies Installed
})

/** npm says `null` when nothing is set, and `undefined` when it is too old to wait. */
export const takesNewest = Effect.flatMap(Exec, (exec) =>
  exec.run('npm', ['config', 'get', 'min-release-age'], { cwd: homedir(), timeout: 10_000 }),
).pipe(
  Effect.map(({ code, stdout }) => code === 0 && stdout.trim() === 'null'),
  Effect.orElseSucceed(() => false),
)

/** Only looked for: it calls itself “9.13”, which is no version of three numbers. */
export const hasTimeout = (env: Env) => Effect.map(firstOnPath({ command: 'timeout' }, env), (path) => path !== null)

/**
 * What `gh` prints about the login stays here: only how it ended is told. Not by `gh auth status`: that fails for an
 * account that isn't in use too, and when offline it says to sign in again.
 */
export const readGitHub = tryGh(['api', 'user', '--silent'], { cwd: homedir(), timeout: 10_000 }).pipe(
  Effect.map((output): Health['gitHub'] => {
    if (output.code === 0) return 'signedIn'
    return problemOf(output).reason === 'signedOut' ? 'signedOut' : 'unknown'
  }),
  Effect.orElseSucceed((): Health['gitHub'] => 'unknown'),
)

/** What the user can copy when something is wrong, so nothing in it may be private. */
export const healthHandlers = Effect.fnUntraced(function* (
  dataDir: string,
  terminals: Stream.Stream<ReadonlyArray<Terminal>>,
) {
  const threads = yield* Threads
  const exec = yield* Exec
  const login = yield* LoginEnv
  const shellAnswer = yield* ShellAnswer
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const installed = (cli: Cli) =>
    Effect.flatMap(login, (env) => readInstalled(cli, env)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    )
  const servers = installedServers().pipe(Effect.provideService(Exec, exec), Effect.provideService(LoginEnv, login))

  return HealthRpc.of({
    ReadHealth: Effect.fnUntraced(function* () {
      const [claude, codex, git, gh, npm, isNewest, languages] = yield* Effect.all(
        [
          installed(CLAUDE),
          installed(CODEX),
          installed(GIT),
          installed(GH),
          installed(NPM),
          Effect.provideService(takesNewest, Exec, exec),
          servers,
        ],
        { concurrency: 'unbounded' },
      )
      const open = Option.getOrElse(yield* Stream.runHead(terminals), () => [])
      return {
        app: VERSION,
        electron: process.versions.electron ?? '',
        agents: [
          { provider: 'claude', installed: claude },
          { provider: 'codex', installed: codex },
        ],
        git,
        gh,
        gitHub: gh._tag === 'Found' ? yield* Effect.provideService(readGitHub, Exec, exec) : null,
        npm: npm._tag === 'Missing' ? null : { installed: npm, takesNewest: isNewest },
        hasTimeout: yield* Effect.flatMap(login, hasTimeout),
        languages,
        shell: tilde((yield* login).SHELL ?? '/bin/zsh'),
        shellAnswered: (yield* shellAnswer) === 'given',
        ...(yield* Effect.promise(() => readSizes(dataDir))),
        running: {
          agents: yield* threads.agents,
          terminals: open.filter(({ state }) => state._tag === 'Running').length,
        },
      } satisfies Health
    }),
  })
})
