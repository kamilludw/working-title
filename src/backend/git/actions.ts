import { Effect, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit, type GitAction, type GitEvent, type Shown } from '../../shared/rpc/git.ts'
import { Desktop } from '../Desktop.ts'
import { isStrange } from '../worktrees/repo.ts'
import { findTarget, readGroup, readStatus } from './changes.ts'
import { ownIndex } from './checkpoints.ts'
import { refuseMarks, takeSide } from './conflicts.ts'
import { fileIn, makeVersionsReader } from './diff.ts'
import { commitAt, git, Hookless, indexFree, loudGit, onPaths, setting, wholeGit } from './git.ts'
import { abort, findDropped, goOn, mergeIn, update } from './operations.ts'
import { refuseLossOfMerge, refuseLossOfStash, refuseTaken } from './overwritten.ts'
import { gitDirAt, readBefore, readNote, readStopped } from './stopped.ts'

const quiet = <E, R>(effect: Effect.Effect<unknown, E, R>) => Stream.drain(Stream.fromEffect(effect))

const refuseConflicts = (paths: ReadonlyArray<string>) =>
  paths.length === 0
    ? Effect.void
    : new Rejected({ message: `Solve and stage the conflicts first: ${paths.join(', ')}` })

/** What stages everything. Refuses while there are conflicts: staging a file is what tells git that its one is solved. */
const stagingAll = Effect.fnUntraced(function* (root: string) {
  const { conflicted, untracked } = yield* readStatus(root)
  yield* refuseConflicts(conflicted)
  return Effect.gen(function* () {
    // With a path, git refuses while it has no files yet.
    yield* git(['add', '-u', '--sparse'], { cwd: root, timeout: 5 * 60_000 })
    // Not `git add -A`, which also takes repos inside this one, such as other worktrees.
    if (untracked.length > 0) yield* onPaths(root, ['add', '--sparse'], untracked)
  })
})

const stage = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
  yield* refuseMarks(root, paths)
  const add = (paths: ReadonlyArray<string>) => onPaths(root, ['add', '-A', '--sparse'], paths)
  if (paths.length === 1) return yield* add(paths)
  // The list may be old. A conflict is only solved by itself, and for one file that is gone git would stage none.
  const { conflicted, untracked } = yield* readStatus(root)
  yield* refuseConflicts(conflicted.filter((path) => paths.includes(path)))
  const known = new Set([...untracked, ...(yield* git(['ls-files', '-z'], { cwd: root })).split('\0')])
  const there = paths.filter((path) => known.has(path))
  // Without any name git would stage everything. With these it says what is wrong.
  yield* add(there.length === 0 ? paths : there)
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

/** Refuses when there is more to commit than the user saw. What is gone since needs no second look. */
const checkShown = Effect.fnUntraced(function* (root: string, { open, paths }: Shown) {
  const env = yield* ownIndex(root)
  const [{ untracked }, ...groups] = yield* Effect.all(
    [readStatus(root, env), readGroup(root, { _tag: 'Staged' }, env), readGroup(root, { _tag: 'Unstaged' }, env)],
    { concurrency: 'unbounded' },
  )
  const changed = groups.flat().flatMap(({ from, path }) => (from === null ? [path] : [from, path]))
  const now = new Set([...untracked, ...changed])
  const there = open.filter(({ path }) => now.has(path))
  const diffs = there.map(
    ({ from, path }) => ({ comparison: { _tag: 'Unstaged' }, path, from, submodule: false }) as const,
  )
  const versions = yield* makeVersionsReader(root, diffs)
  const isSame = versions.every((version, index) => version === null || version === there[index]?.version)
  if (isSame && (paths === null || now.isSubsetOf(new Set(paths)))) return
  return yield* new Rejected({ message: 'The files changed meanwhile. Look again.' })
}, Effect.scoped)

const commit = ({ all, amend, message }: Extract<GitAction, { _tag: 'Commit' }>, root: string) => {
  if (message.trim() === '') return Stream.fail(new Rejected({ message: 'Write a message first.' }))
  const run = loudGit(['commit', ...(amend ? ['--amend'] : []), '-F', '-'], { cwd: root, input: message })
  const ready = Effect.gen(function* () {
    if (amend === null || (yield* readStatus(root)).commit === amend) return
    return yield* new Rejected({ message: 'The last commit has changed since. Amend the new one?' })
  })
  if (!all) return Stream.unwrap(Effect.as(ready, run))
  // Nothing was staged before, and nothing should be when a hook refuses.
  const unstage = Effect.ignore(git(['reset', '-q', '--', '.'], { cwd: root }))
  return Stream.unwrap(
    Effect.map(ready.pipe(Effect.andThen(checkShown(root, all)), Effect.andThen(stagingAll(root))), (stage) =>
      // Staging waits for an agent's git too, which may have committed by then.
      Stream.concat(quiet(Effect.andThen(stage, ready)), run).pipe(
        Stream.onExit((exit) => (exit._tag === 'Failure' ? unstage : Effect.void)),
      ),
    ),
  )
}

/** All worktrees share the stashes, so by now it may have another number, or be gone. */
const findStash = Effect.fnUntraced(function* (root: string, commit: Commit) {
  const at = (yield* git(['stash', 'list', '--format=%H'], { cwd: root })).split('\n').indexOf(commit)
  return at === -1 ? yield* new Rejected({ message: 'This stash is no longer there.' }) : `stash@{${at}}`
})
/** Git only drops by number, and an agent can stash something between looking that up and using it. */
export const dropStash = Effect.fnUntraced(function* (root: string, commit: Commit) {
  const said = yield* git(['stash', 'drop', yield* findStash(root, commit)], { cwd: root })
  const dropped = /\(([0-9a-f]+)\)\s*$/.exec(said)?.[1]
  if (dropped === undefined || dropped === commit) return
  const name = yield* git(['log', '-1', '--no-show-signature', '--format=%s', dropped, '--'], { cwd: root })
  yield* git(['stash', 'store', `--message=${name.trim()}`, dropped], { cwd: root })
  return yield* new Rejected({ message: 'The stashes changed meanwhile, so nothing was dropped. Try again.' })
})

const push = Effect.fnUntraced(function* (root: string, shown: string) {
  const { branch, upstream } = yield* readStatus(root)
  if (branch === null) return yield* new Rejected({ message: 'Check out a branch first: this is a loose commit.' })
  if (branch !== shown) return yield* new Rejected({ message: `${shown} is no longer checked out here.` })
  const target = yield* findTarget(root, branch, upstream)
  if (target === 'Fork')
    return yield* new Rejected({ message: 'This pull request comes from a fork, so there is no branch to push to.' })
  if (target === 'Upstream') {
    // Told otherwise, git would push nothing, or every branch that is on the server too.
    const isTold = ['upstream', 'tracking'].includes(yield* setting(root, 'push.default'))
    return loudGit([...(isTold ? [] : ['-c', 'push.default=current']), 'push'], { cwd: root })
  }
  const remotes = (yield* git(['remote'], { cwd: root })).split('\n').filter(Boolean)
  const wanted = [
    yield* setting(root, `branch.${branch}.pushRemote`),
    yield* setting(root, 'remote.pushDefault'),
    'origin',
  ]
  const remote = wanted.find((name) => remotes.includes(name)) ?? remotes[0]
  if (remote === undefined) return yield* new Rejected({ message: 'This repository has no remote to push to.' })
  const ref = `refs/heads/${branch}`
  return loudGit(['push', '--set-upstream', '--', remote, `${ref}:${ref}`], { cwd: root })
})

/** What a pull does, but with a look at what it would overwrite before it goes on from fetching. */
const pull = (root: string) => {
  const join = Effect.gen(function* () {
    yield* indexFree(root)
    const fetched = ((yield* readNote(yield* gitDirAt(root), 'FETCH_HEAD')) ?? '')
      .split('\n')
      .map((it) => it.split('\t'))
    const [[commit = '', mark] = [], next] = fetched
    // Told to rebase, git would refuse for any change in the folder, though there is nothing to rebase.
    // Git says itself what is wrong when there is not exactly one thing to pull.
    if (mark !== '' || next?.[1] === '') return loudGit(['pull', '--no-rebase', '--ff-only'], { cwd: root })
    yield* refuseLossOfMerge(root, commit, null)
    return mergeIn(root, 'merge', ['pull', '--no-rebase', '--ff-only', '.', commit], commit.slice(0, 7))
  })
  return Stream.concat(loudGit(['fetch'], { cwd: root }), Stream.unwrap(join))
}

/** Halfway, some of the changes would be in the folder and some only in the stash. */
const stash = (root: string, args: ReadonlyArray<string>) =>
  wholeGit(['stash', ...args], {
    cwd: root,
    onStopped: () => new Rejected({ message: 'Stopped halfway. Look at the changes and the stashes.' }),
  })

type Emits<A> = Stream.Stream<A, Rejected, Desktop | Effect.Services<ReturnType<typeof git>>>

/** Emits what git prints while it does it. */
const run = (root: string, action: Exclude<GitAction, { _tag: 'Update' }>): Emits<string> => {
  switch (action._tag) {
    case 'Stage':
      return quiet(action.paths === null ? Effect.flatten(stagingAll(root)) : stage(root, action.paths))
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
      const args = ['push', '--include-untracked', ...(name === '' ? [] : [`--message=${name}`])]
      const check = Effect.gen(function* () {
        if ((yield* commitAt(root, 'HEAD')) !== null) yield* refuseLossOfStash(root)
      })
      return Stream.unwrap(Effect.as(check, stash(root, args)))
    }
    case 'Unstash':
      return Stream.unwrap(
        Effect.as(
          Effect.all([
            findStash(root, action.commit),
            refuseLossOfMerge(root, action.commit, `${action.commit}^1`),
            refuseTaken(root, action.commit),
          ]),
          Stream.concat(
            // By its hash, which stays the same whatever other worktrees do meanwhile.
            stash(root, ['apply', '--index', action.commit]),
            action.drop ? quiet(dropStash(root, action.commit)) : Stream.empty,
          ).pipe(
            // Git did nothing yet. The stash stays, as only that still knows what was staged.
            Stream.catch((error) =>
              error.message.includes('Try without --index')
                ? stash(root, ['apply', action.commit])
                : Stream.fail(error),
            ),
          ),
        ),
      )
    case 'DropStash':
      return quiet(dropStash(root, action.commit))
    case 'Push':
      return Stream.unwrap(push(root, action.branch))
    case 'Pull':
      return pull(root)
    case 'Fetch':
      return loudGit(['fetch'], { cwd: root })
    case 'Continue':
      return Stream.unwrap(goOn(root))
    case 'Abort':
      return Stream.unwrap(abort(root))
    case 'TakeSide':
      return quiet(takeSide(root, action.path, action.side))
  }
}

/** Those that replace commits, or add some that the user didn't write here. */
const isMove = (action: GitAction) => action._tag === 'Continue' || (action._tag === 'Commit' && action.amend !== null)

const saying = Stream.map((text: string): GitEvent => ({ _tag: 'Said', text }))

/** Ends with the way back, if the branch is somewhere else afterwards and nothing waits to be finished. */
const withWayBack = (root: string, step: Emits<string>, files: boolean): Emits<GitEvent> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const status = yield* readStatus(root)
      const finished = (yield* readStopped(root, status))?.kind ?? null
      const { branch, commit } = finished === null ? status : yield* readBefore(root, finished, status)
      const moved = Effect.gen(function* () {
        const now = yield* readStatus(root)
        const isDone = (yield* readStopped(root, now)) === null
        if (!isDone || !commit || !now.commit || now.commit === commit || now.branch !== branch) return Stream.empty
        const way = { _tag: 'Tip', branch, from: now.commit, to: Commit.make(commit), files } as const
        return Stream.succeed<GitEvent>({ _tag: 'Moved', way, finished })
      })
      return Stream.concat(saying(step), Stream.unwrap(moved))
    }),
  )

const runAny = (root: string, action: GitAction): Emits<GitEvent> => {
  if (action._tag === 'Update')
    return Stream.unwrap(
      Effect.map(update(root, action), ({ fetched, joined }) =>
        // An agent may have begun to commit meanwhile, which the way back must not leave out.
        Stream.concat(saying(fetched), Stream.unwrap(Effect.as(indexFree(root), withWayBack(root, joined, true)))),
      ),
    )
  const step = run(root, action)
  if (action._tag === 'Abort')
    return Stream.unwrap(
      Effect.map(findDropped(root), (find) => {
        const moved = Effect.map(find, (way) =>
          way === null ? Stream.empty : Stream.succeed<GitEvent>({ _tag: 'Moved', way, finished: null }),
        )
        return Stream.concat(saying(step), Stream.unwrap(moved))
      }),
    )
  return isMove(action) ? withWayBack(root, step, action._tag !== 'Commit') : saying(step)
}

/** Emits what git says, and the way back after a step that moved the branch. An update only begins once it has fetched. */
export const runAction = (root: string, action: GitAction): Emits<GitEvent> =>
  Stream.unwrap(
    Effect.map(Effect.andThen(indexFree(root), isStrange(root)), (hookless) =>
      Stream.provideService(runAny(root, action), Hookless, hookless),
    ),
  )
