import { stripVTControlCharacters } from 'node:util'
import { Effect, Queue, Schedule, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Commit, GitAction } from '../../shared/rpc/git.ts'
import { Desktop } from '../Desktop.ts'
import { readStatus } from './changes.ts'
import { fileIn } from './diff.ts'
import { git, tryGit } from './git.ts'

/** Hooks may run a whole test suite. The user can stop them. */
const TIMEOUT = 60 * 60_000
/** Of a long story, the end says what went wrong. */
const MAX_REASON = 8_000

/** Runs git and emits what it and the repo's hooks print. Fails with the same. */
const loudGit = (args: ReadonlyArray<string>, options: { readonly cwd: string; readonly input?: string }) =>
  Stream.callback<string, Rejected, Effect.Services<ReturnType<typeof git>>>((queue) =>
    Effect.gen(function* () {
      let said = ''
      const { code } = yield* tryGit(args, {
        ...options,
        // Unlike ours, the tools in hooks need to read more than ASCII.
        env: { LC_ALL: 'en_US.UTF-8' },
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

const quiet = <E, R>(effect: Effect.Effect<unknown, E, R>) => Stream.drain(Stream.fromEffect(effect))

/** Runs git on exactly these files, whatever characters are in their names. */
const onPaths = (root: string, args: ReadonlyArray<string>, paths: ReadonlyArray<string>) =>
  git([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: root,
    input: paths.map((path) => `${path}\0`).join(''),
    env: { GIT_LITERAL_PATHSPECS: '1' },
    timeout: 5 * 60_000,
  })

/** What stages everything. Refuses while there are conflicts: staging a file is what tells git that its one is solved. */
const stagingAll = Effect.fnUntraced(function* (root: string) {
  const { conflicted, untracked } = yield* readStatus(root)
  if (conflicted.length > 0)
    return yield* new Rejected({ message: `Solve and stage the conflicts first: ${conflicted.join(', ')}` })
  return Effect.gen(function* () {
    yield* git(['add', '-u', '--', '.'], { cwd: root, timeout: 5 * 60_000 })
    // Not `git add -A`, which also takes repos inside this one, such as other worktrees.
    if (untracked.length > 0) yield* onPaths(root, ['add'], untracked)
  })
})

/** Writes a file as it is staged. Unlike `git restore`, it only takes files, and without `--force` it replaces nothing. */
const checkOut = (root: string, path: string, force: ReadonlyArray<'--force'>) =>
  git(['checkout-index', '--index', '-z', '--stdin', ...force], { cwd: root, input: `${path}\0` })

const restore = Effect.fnUntraced(function* (root: string, path: string) {
  // After `git add --intent-to-add` git has the name of a file, but not what is in it.
  const intended = yield* git(['diff', '--name-only', '--no-renames', '--diff-filter=A', '--', path], {
    cwd: root,
    env: { GIT_LITERAL_PATHSPECS: '1' },
  })
  if (intended !== '') return yield* new Rejected({ message: `${path} is new: there is nothing to go back to.` })
  yield* checkOut(root, path, ['--force'])
})

const commit = ({ all, amend, message }: Extract<GitAction, { _tag: 'Commit' }>, root: string) => {
  if (message.trim() === '') return Stream.fail(new Rejected({ message: 'Write a message first.' }))
  const run = loudGit(['commit', ...(amend ? ['--amend'] : []), '-F', '-'], { cwd: root, input: message })
  const ready = Effect.gen(function* () {
    if (amend === null || (yield* readStatus(root)).commit === amend) return
    return yield* new Rejected({ message: 'There is another commit by now. Amend that one?' })
  })
  if (!all) return Stream.unwrap(Effect.as(ready, run))
  // Nothing was staged before, and nothing should be when a hook refuses. A stopped git takes a moment to let go.
  const unstage = git(['reset', '-q', '--', '.'], { cwd: root }).pipe(
    Effect.retry({ times: 10, schedule: Schedule.spaced('200 millis') }),
    Effect.ignore,
  )
  return Stream.unwrap(
    Effect.map(Effect.andThen(ready, stagingAll(root)), (stage) =>
      Stream.concat(quiet(stage), run).pipe(Stream.onExit((exit) => (exit._tag === 'Failure' ? unstage : Effect.void))),
    ),
  )
}

/** All worktrees share the stashes, so by now it may have another number, or be gone. */
const findStash = Effect.fnUntraced(function* (root: string, commit: Commit) {
  const at = (yield* git(['stash', 'list', '--format=%H'], { cwd: root })).split('\n').indexOf(commit)
  return at === -1 ? yield* new Rejected({ message: 'This stash is no longer there.' }) : `stash@{${at}}`
})
/** Git only drops by number, and an agent can stash something between looking that up and using it. */
const dropStash = Effect.fnUntraced(function* (root: string, commit: Commit) {
  const said = yield* git(['stash', 'drop', yield* findStash(root, commit)], { cwd: root })
  const dropped = /\(([0-9a-f]+)\)\s*$/.exec(said)?.[1]
  if (dropped === undefined || dropped === commit) return
  const name = yield* git(['log', '-1', '--no-show-signature', '--format=%s', dropped, '--'], { cwd: root })
  yield* git(['stash', 'store', `--message=${name.trim()}`, dropped], { cwd: root })
  return yield* new Rejected({ message: 'The stashes changed meanwhile, so nothing was dropped. Try again.' })
})

const push = Effect.fnUntraced(function* (root: string) {
  const { stdout } = yield* tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root })
  const branch = stdout.trim()
  if (branch === '') return yield* new Rejected({ message: 'Check out a branch first: this is a loose commit.' })
  const { upstream } = yield* readStatus(root)
  const setting = (name: string) =>
    Effect.map(tryGit(['config', '--get', name], { cwd: root }), ({ stdout }) => stdout.trim())
  const target = yield* setting(`branch.${branch}.merge`)
  if (target.startsWith('refs/pull/'))
    return yield* new Rejected({ message: 'This pull request comes from a fork, so there is no branch to push to.' })
  const own = target === `refs/heads/${branch}`
  const head = yield* tryGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: root })
  const main = ['origin/main', 'origin/master', head.stdout.trim()]
  // A branch that was made from `origin/main` follows that one until it has its own.
  if (upstream !== null && (own || !main.includes(upstream.from))) return loudGit(['push'], { cwd: root })
  const remotes = (yield* git(['remote'], { cwd: root })).split('\n').filter(Boolean)
  const wanted = [yield* setting(`branch.${branch}.pushRemote`), yield* setting('remote.pushDefault'), 'origin']
  const remote = wanted.find((name) => remotes.includes(name)) ?? remotes[0]
  if (remote === undefined) return yield* new Rejected({ message: 'This repository has no remote to push to.' })
  const ref = `refs/heads/${branch}`
  return loudGit(['push', '--set-upstream', '--', remote, `${ref}:${ref}`], { cwd: root })
})

/** Emits what git prints while it does it. */
export const runAction = (
  root: string,
  action: GitAction,
): Stream.Stream<string, Rejected, Desktop | Effect.Services<ReturnType<typeof git>>> => {
  switch (action._tag) {
    case 'Stage':
      return quiet(
        action.paths === null ? Effect.flatten(stagingAll(root)) : onPaths(root, ['add', '-A'], action.paths),
      )
    case 'Unstage':
      return quiet(onPaths(root, ['reset', '-q'], action.paths))
    case 'Restore':
      return quiet(restore(root, action.path))
    case 'Undelete':
      return quiet(checkOut(root, action.path, []))
    case 'Trash':
      return quiet(
        Effect.gen(function* () {
          const at = yield* fileIn(root, action.path)
          // The list may be old: by now the file may be somebody's staged work.
          const { untracked } = yield* readStatus(root)
          if (!untracked.includes(action.path))
            return yield* new Rejected({ message: `${action.path} is no longer untracked.` })
          yield* (yield* Desktop).trash(at)
        }),
      )
    case 'Commit':
      return commit(action, root)
    case 'Stash': {
      const name = action.name.trim()
      return loudGit(['stash', 'push', '--include-untracked', ...(name === '' ? [] : [`--message=${name}`])], {
        cwd: root,
      })
    }
    case 'Unstash':
      return Stream.unwrap(
        Effect.as(
          findStash(root, action.commit),
          Stream.concat(
            // By its hash, which stays the same whatever other worktrees do meanwhile.
            loudGit(['stash', 'apply', action.commit], { cwd: root }),
            action.drop ? quiet(dropStash(root, action.commit)) : Stream.empty,
          ),
        ),
      )
    case 'DropStash':
      return quiet(dropStash(root, action.commit))
    case 'Push':
      return Stream.unwrap(push(root))
    case 'Pull':
      return loudGit(['pull', '--ff-only'], { cwd: root })
    case 'Fetch':
      return loudGit(['fetch'], { cwd: root })
  }
}
