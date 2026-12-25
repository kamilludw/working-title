import { stripVTControlCharacters } from 'node:util'
import { Context, Effect, Queue, Schedule, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit } from '../../shared/rpc/git.ts'
import { Exec, type ExecOptions } from '../Exec.ts'
import { isFromFork } from '../worktrees/head.ts'

const ENV = {
  // A question on a terminal that isn't there would wait for ever.
  GIT_TERMINAL_PROMPT: '0',
  // Looking must not lock the index while an agent commits.
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

/** What a program can read, whatever the user prefers to see. */
const PLAIN = ['-c', 'core.quotePath=false', '-c', 'log.showSignature=false']

/** A repo can bring its own hooks. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']

/**
 * Whether git leaves out the repo's hooks, for an action where a stranger's branch is checked out in a folder without a
 * mark. Found out once, by `isStrange`, as asking for it takes git too.
 */
export const Hookless = Context.Reference<boolean>('hearthside/backend/Hookless', { defaultValue: () => false })

/** Runs git and returns whatever it says and how it ended. In a worktree with a stranger's code, without its hooks. */
export const tryGit = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const exec = yield* Exec
  // Not only for commits: staging a file runs one too.
  const isHookless = (yield* Hookless) || (yield* Effect.promise(() => isFromFork(options.cwd)))
  const hooks = isHookless ? NO_HOOKS : []
  return yield* exec.run('git', ['--no-pager', ...PLAIN, ...hooks, ...args], {
    ...options,
    env: { ...ENV, ...options.env },
  })
})

/** What git says of a file that became shorter while it read it, as it does for a moment whenever one is written. */
const MOVING = /^error: short read while indexing /m
/** Runs git and returns its output. Fails with what git says about it. */
export const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  // It gave up before it did anything, so nothing is done twice.
  const { code, stderr, stdout } = yield* tryGit(args, options).pipe(
    Effect.repeat({
      while: (it) => it.code !== 0 && MOVING.test(it.stderr),
      schedule: Schedule.spaced('50 millis'),
      times: 5,
    }),
  )
  if (code === 0) return stdout
  return yield* new Rejected({ message: stderr.trim().replace(/^(fatal|error): /, '') || `git ${args[0]} failed.` })
})

/** The commit that a name stands for, null when there is none. A name that looks like an option isn't taken for one. */
export const commitAt = (root: string, name: string) =>
  Effect.map(
    tryGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`], { cwd: root }),
    ({ code, stdout }) => (code === 0 ? Commit.make(stdout.trim()) : null),
  )
/** A git setting, empty when it isn't set. */
export const setting = (root: string, name: string) =>
  Effect.map(tryGit(['config', '--get', name], { cwd: root }), ({ stdout }) => stdout.trim())

/** Hooks may run a whole test suite. The user can stop them. */
const TIMEOUT = 60 * 60_000
/** Of a long story, the end says what went wrong. */
const MAX_REASON = 8_000

/** Runs git and emits what it and the repo's hooks print. Fails with the same. */
export const loudGit = (args: ReadonlyArray<string>, options: { readonly cwd: string; readonly input?: string }) =>
  Stream.callback<string, Rejected, Effect.Services<ReturnType<typeof git>>>((queue) =>
    Effect.gen(function* () {
      let said = ''
      const { code } = yield* tryGit(args, {
        ...options,
        // Unlike ours, the tools in hooks need to read more than ASCII.
        // Nobody could answer an editor, so messages stay as git proposes them.
        env: { LC_ALL: 'en_US.UTF-8', GIT_EDITOR: 'true' },
        timeout: TIMEOUT,
        onOutput: (chunk) => {
          // Progress overwrites its own line.
          const text = stripVTControlCharacters(chunk).replace(/\r+\n?/g, '\n')
          said = (said + text).slice(-MAX_REASON)
          Queue.offerUnsafe(queue, text)
        },
      })
      if (code !== 0) return yield* new Rejected({ message: said.trim() || `git ${args[0]} failed.` })
      Queue.endUnsafe(queue)
    }),
  )

/** Runs git on exactly these files, whatever characters are in their names. */
export const onPaths = (root: string, args: ReadonlyArray<string>, paths: ReadonlyArray<string>) =>
  git([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: root,
    input: paths.map((path) => `${path}\0`).join(''),
    env: { GIT_LITERAL_PATHSPECS: '1' },
    timeout: 5 * 60_000,
  })
