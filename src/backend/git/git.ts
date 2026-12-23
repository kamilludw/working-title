import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Exec, type ExecOptions } from '../Exec.ts'

const ENV = {
  // A question on a terminal that isn't there would wait for ever.
  GIT_TERMINAL_PROMPT: '0',
  // Looking must not lock the index while an agent commits.
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

/** Runs git and returns whatever it says and how it ended. */
export const tryGit = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const exec = yield* Exec
  return yield* exec.run('git', ['--no-pager', '-c', 'core.quotePath=false', ...args], {
    ...options,
    env: { ...ENV, ...options.env },
  })
})

/** Runs git and returns its output. Fails with what git says about it. */
export const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const { code, stderr, stdout } = yield* tryGit(args, options)
  if (code === 0) return stdout
  return yield* new Rejected({ message: stderr.trim().replace(/^(fatal|error): /, '') || `git ${args[0]} failed.` })
})
