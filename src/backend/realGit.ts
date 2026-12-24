import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Env } from './LoginEnv.ts'

const canRun = (path: string) => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Unlike `xcrun` and the stand-in, this never offers to install the developer tools. */
const askXcode = (env: Env, tell: (tools: string) => void) =>
  execFile('/usr/bin/xcode-select', ['-p'], { env }, (error, tools) => {
    if (!error) tell(tools.trim())
  })

export const makeRealGit = (ask: (env: Env, tell: (tools: string) => void) => void) => {
  let hasAsked = false
  let real: string | null = null
  return (env: Env) => {
    const first = (env.PATH ?? '').split(delimiter).find((dir) => dir !== '' && canRun(join(dir, 'git')))
    if (first !== '/usr/bin') return 'git'
    if (!hasAsked) {
      hasAsked = true
      ask(env, (tools) => (real = join(tools, 'usr/bin/git')))
    }
    return real !== null && canRun(real) ? real : 'git'
  }
}

/**
 * What to run for `git`. Apple's `/usr/bin/git` only looks up the real one, again at every start, which takes longer
 * than most of what the app asks. Nobody waits for the answer, and any other git that comes first on `PATH` stays.
 */
export const realGit = makeRealGit(askXcode)
