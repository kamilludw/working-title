import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { Context, Effect, Queue, Schedule, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit } from '../../shared/rpc/git.ts'
import { Exec, type ExecOptions } from '../Exec.ts'
import { gitDirOf, isFromFork } from '../worktrees/head.ts'

const ENV = {
  // A question on a terminal that isn't there would wait for ever.
  GIT_TERMINAL_PROMPT: '0',
  // Looking must not lock the index while an agent commits.
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

/**
 * What a program can read, whatever the user prefers to see. New files count, also before a folder is removed. What git
 * solves from memory stays listed as conflicted, or a merge that waits for a look at it would seem to have failed.
 */
const PLAIN = [
  'core.quotePath=false',
  'diff.relative=false',
  'log.showSignature=false',
  'rerere.autoupdate=false',
  'status.showUntrackedFiles=normal',
].flatMap((setting) => ['-c', setting])

/** A repo can bring its own hooks. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']

/** For a branch of our choice. FETCH_HEAD stays what the user or an agent fetched, who may be about to merge it. */
export const FETCH = ['fetch', '--no-write-fetch-head']

/**
 * Whether git leaves out the repo's hooks, for an action where a stranger's branch is checked out in a folder without a
 * mark. Found out once, by `isStrange`, as asking for it takes git too.
 */
export const Hookless = Context.Reference<boolean>('hearthside/backend/Hookless', { defaultValue: () => false })

/** Runs git and returns whatever it says and how it ended. In a worktree with a stranger's code, without its hooks. */
export const tryGit = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const exec = yield* Exec
  // Not only for commits: staging a file runs one too, and so does looking at what changed, in an index of our own.
  const isHookless =
    options.env?.GIT_INDEX_FILE !== undefined ||
    (yield* Hookless) ||
    (yield* Effect.promise(() => isFromFork(options.cwd)))
  const hooks = isHookless ? NO_HOOKS : []
  return yield* exec.run('git', ['--no-pager', ...PLAIN, ...hooks, ...args], {
    ...options,
    env: { ...ENV, ...options.env },
  })
})

/**
 * What git says of a file that became shorter while it read it, as it does for a moment whenever one is written, and when
 * another git, say an agent's, is at work here.
 */
const PASSING = /^error: short read while indexing |^fatal: Unable to create '.*\/index\.lock': File exists/m
/** Runs git and returns its output. Fails with what git says about it. */
export const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  // It gave up before it did anything, so nothing is done twice.
  const { code, stderr, stdout } = yield* tryGit(args, options).pipe(
    Effect.repeat({
      while: (it) => it.code !== 0 && PASSING.test(it.stderr),
      schedule: Schedule.spaced('100 millis'),
      times: 10,
    }),
  )
  if (code === 0) return stdout
  return yield* new Rejected({ message: stderr.trim().replace(/^(fatal|error): /, '') || `git ${args[0]} failed.` })
})

/**
 * Waits up to a second for another git, say an agent's, to let go of the index. Comes before what a step checks: that
 * git may be about to move the branch. Nor could the step be asked again once it complains, as a hook may have run.
 */
export const indexFree = (root: string) =>
  Effect.tryPromise(async () => access(join(await gitDirOf(root), 'index.lock'))).pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), times: 10 }),
    Effect.ignore,
  )

/** The commit that a name stands for, null when there is none. A name that looks like an option isn't taken for one. */
export const commitAt = (root: string, name: string) =>
  Effect.map(
    tryGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`], { cwd: root }),
    ({ code, stdout }) => (code === 0 ? Commit.make(stdout.trim()) : null),
  )
/**
 * The full reference of a branch, named as in `Distance`. By its name alone, git takes a tag called the same. Null when
 * there is no such branch.
 */
export const branchRef = Effect.fnUntraced(function* (root: string, name: string) {
  for (const ref of [`refs/remotes/${name}`, `refs/heads/${name}`])
    if ((yield* tryGit(['show-ref', '--verify', '--quiet', '--', ref], { cwd: root })).code === 0) return ref
  return null
})
/** A git setting, empty when it isn't set. */
export const setting = (root: string, name: string) =>
  Effect.map(tryGit(['config', '--get', name], { cwd: root }), ({ stdout }) => stdout.trim())

/** Hooks may run a whole test suite. The user can stop them. */
const TIMEOUT = 60 * 60_000
/** Of a long story, the end says what went wrong. */
const MAX_REASON = 8_000

interface LoudOptions {
  readonly cwd: string
  readonly input?: string
}
type Ran = ReturnType<typeof tryGit>
const loudly = (
  args: ReadonlyArray<string>,
  options: LoudOptions,
  /** Null when it was stopped, but had done all that matters. */
  untilStopped: (ran: Ran) => Effect.Effect<Effect.Success<Ran> | null, Rejected, Effect.Services<Ran>>,
) =>
  Stream.callback<string, Rejected, Effect.Services<Ran>>((queue) =>
    Effect.gen(function* () {
      let said = ''
      const git = tryGit(args, {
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
      const ran = yield* untilStopped(git)
      if (ran !== null && ran.code !== 0)
        return yield* new Rejected({ message: said.trim() || `git ${args[0]} failed.` })
      Queue.endUnsafe(queue)
    }),
  )
/** Runs git and emits what it and the repo's hooks print. Fails with the same. */
export const loudGit = (args: ReadonlyArray<string>, options: LoudOptions) => loudly(args, options, (ran) => ran)

/** How a step hears that the user wants to stop it. Until it takes over, it is simply interrupted. */
export const Stopping = Context.Reference<{
  /** From now on it has to end by itself, soon after `asked`. Interrupts when that was already. */
  readonly takeOver: Effect.Effect<void>
  readonly asked: Effect.Effect<void>
  /** When nobody would wait any longer: a filter may hang on the network. */
  readonly givenUp: Effect.Effect<void>
}>('hearthside/backend/Stopping', {
  defaultValue: () => ({ takeOver: Effect.void, asked: Effect.never, givenUp: Effect.never }),
})

/**
 * The same for git that writes the user's files, which would be left half written when it is stopped. After a Stop it
 * goes on until it ends or `isSettled`, such as when only a hook still runs. Then, or when that takes too long, it is
 * stopped, and `onStopped` says what that means: when it doesn't fail, the step counts as done.
 */
export const wholeGit = (
  args: ReadonlyArray<string>,
  {
    cwd,
    isSettled = Effect.succeed(false),
    onStopped,
  }: {
    readonly cwd: string
    readonly isSettled?: Effect.Effect<boolean, Rejected, Exec>
    readonly onStopped: (isSettled: boolean) => Effect.Effect<void, Rejected, Exec>
  },
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { asked, givenUp, takeOver } = yield* Stopping
      yield* takeOver
      let was = false
      const settled = isSettled.pipe(
        // Not being able to look is no reason to stop it halfway.
        Effect.orElseSucceed(() => false),
        // Twice in a row: a git that has nothing left to do but tidy up ends by itself, and stopped then it can leave a lock.
        Effect.map((is) => {
          const isSure = is && was
          was = is
          return isSure
        }),
        Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('100 millis') }),
      )
      const enough = Effect.andThen(asked, Effect.raceFirst(settled, Effect.as(givenUp, false)))
      return loudly(args, { cwd }, (ran) =>
        Effect.raceFirst(ran, enough).pipe(
          Effect.flatMap((end) => (typeof end === 'boolean' ? Effect.as(onStopped(end), null) : Effect.succeed(end))),
        ),
      )
    }),
  )

/** Tells whether another commit or branch is checked out since. Git only notes that down once all files are written. */
export const watchHead = Effect.fnUntraced(function* (root: string) {
  const read = tryGit(['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], { cwd: root })
  const { stdout: before } = yield* read
  return Effect.map(read, ({ code, stdout }) => code === 0 && stdout !== before)
})

export const halfway = (name: string) => `Stopped halfway. Some files are already those of ${name}.`
export const inStash = (name: string) => `Your changes are in the stash “${name}”.`

/** Runs git on exactly these files, whatever characters are in their names. */
export const onPaths = (root: string, args: ReadonlyArray<string>, paths: ReadonlyArray<string>) =>
  git([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: root,
    input: paths.map((path) => `${path}\0`).join(''),
    env: { GIT_LITERAL_PATHSPECS: '1' },
    timeout: 5 * 60_000,
  })
