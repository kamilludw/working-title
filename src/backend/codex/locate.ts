import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ProviderError } from '../Driver.ts'
import { agentEnv, type Env } from '../LoginEnv.ts'

/** The build inside ChatGPT.app when v0 was written; every feature we use was checked against it. */
export const MINIMUM = '0.171.0-alpha.13'
/** Undocumented path, so it can move. */
const CHATGPT_APP = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'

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

/** First Codex that is new enough: the login shell's `PATH`, then ChatGPT.app. */
export const locate = Effect.fn('codex.locate')(function* (env: Env) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const onPath = (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, 'codex'))
  const tooOld: Array<string> = []
  for (const candidate of new Set([...onPath, CHATGPT_APP])) {
    const executable = yield* Effect.promise(() =>
      access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      ),
    )
    if (!executable) continue
    const output = yield* spawner
      .string(
        ChildProcess.make(candidate, ['--version'], {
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
    if (compareVersions(version, MINIMUM) >= 0) return candidate
    tooOld.push(`${candidate} is ${version}`)
  }
  return yield* new ProviderError({
    message:
      tooOld.length > 0
        ? `Codex is too old: ${tooOld.join(', ')}. Version ${MINIMUM} or newer is needed.`
        : 'Codex was not found. Install the Codex CLI or the ChatGPT desktop app, then try again.',
  })
})
