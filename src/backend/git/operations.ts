import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit, type GitAction, type Stopped, type WayBack } from '../../shared/rpc/git.ts'
import { addsNothing, PARENT } from '../worktrees/repo.ts'
import { readStatus } from './changes.ts'
import { isReplaced, ownIndex, QUIET } from './checkpoints.ts'
import {
  branchRef,
  commitAt,
  FETCH,
  git,
  halfway,
  inStash,
  loudGit,
  setting,
  tryGit,
  watchHead,
  wholeGit,
} from './git.ts'
import { refuseLoss, refuseLossOfAbort, refuseLossOfMerge, refuseLossOfRepeat } from './overwritten.ts'
import { gitDirAt, readBefore, readNote, readStopped, unfinished } from './stopped.ts'

const COMMANDS = { merge: 'merge', rebase: 'rebase', cherryPick: 'cherry-pick', revert: 'revert' } as const

/** Stopping at conflicts is no failure: the user goes on from there. */
export const untilConflicts = (root: string, output: ReturnType<typeof loudGit>) =>
  output.pipe(
    Stream.catch((error) =>
      Stream.unwrap(
        Effect.map(
          Effect.orElseSucceed(readStatus(root), () => ({ conflicted: [] })),
          ({ conflicted }) => (conflicted.length > 0 ? Stream.empty : Stream.fail(error)),
        ),
      ),
    ),
  )

/**
 * Runs git where it brings the changes of `name` into the files and moves the branch: a merge, a pick or a revert. A
 * Stop before it has moved takes them out again.
 */
export const mergeIn = (
  root: string,
  kind: Exclude<keyof typeof COMMANDS, 'rebase'>,
  args: ReadonlyArray<string>,
  name: string,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const gitDir = yield* gitDirAt(root)
      const hasMoved = yield* watchHead(root)
      const isStashed = Effect.map(readNote(gitDir, 'MERGE_AUTOSTASH'), (stash) => stash !== null)
      const writtenAt = Effect.gen(function* () {
        const file = statSync(join(gitDir, 'AUTO_MERGE'), { bigint: true, throwIfNoEntry: false })
        return file?.mtimeNs ?? (yield* readNote(gitDir, 'AUTO_MERGE'))
      })
      // An unstash leaves its own there.
      const old = yield* writtenAt
      // Git notes the result down when all files are written, and then lets go of the index. Hooks run after that.
      const isWritten = Effect.gen(function* () {
        const at = yield* writtenAt
        return at !== null && at !== old && !existsSync(join(gitDir, 'index.lock'))
      })
      // With `merge.autoStash`, the last thing git does is to bring back the user's changes.
      const isSettled = Effect.gen(function* () {
        return (yield* hasMoved) ? !(yield* isStashed) : yield* isWritten
      })
      const onStopped = Effect.fnUntraced(function* (isSettled: boolean) {
        const isDone = yield* hasMoved
        const hasStash = yield* isStashed
        // Forgets what is done, or never got to its hooks, and puts what git set aside into the stash.
        if (isDone || hasStash) yield* tryGit([COMMANDS[kind], '--quit'], { cwd: root })
        const why = [...(isDone || isSettled ? [] : [halfway(name)]), ...(hasStash ? [inStash('autostash')] : [])]
        if (why.length > 0) return yield* new Rejected({ message: why.join('\n') })
        if (isDone) return
        // As an abort does it, but git may not have noted down yet that there is one.
        const stash = yield* Effect.gen(function* () {
          yield* refuseLossOfAbort(root, 'HEAD', false)
          const stash = yield* stashOthers(root, kind, [])
          yield* git(['reset', '--merge'], { cwd: root, timeout: 600_000 })
          return stash
        }).pipe(Effect.mapError(() => new Rejected({ message: halfway(name) })))
        return yield* stash === null ? Effect.interrupt : new Rejected({ message: inStash(stash) })
      })
      return wholeGit(args, { cwd: root, isSettled, onStopped })
    }),
  )

/** Runs `git rebase`. A Stop waits while git writes files, so that an abort later finds none half written. */
const rebaseOnto = (root: string, args: ReadonlyArray<string>, name: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const gitDir = yield* gitDirAt(root)
      const isThere = (note: string) => existsSync(join(gitDir, note))
      const hasMoved = yield* watchHead(root)
      // It has the index for as long as it writes. Between its first note and the new base it is about to.
      const isSettled = Effect.map(hasMoved, (is) => (is || !isThere('rebase-merge')) && !isThere('index.lock'))
      const onStopped = Effect.fnUntraced(function* (isSettled: boolean) {
        if (!isSettled) return yield* new Rejected({ message: halfway(name) })
        // Back on the branch, only git's notes are left to clear away.
        const isDone =
          (yield* hasMoved) && (yield* tryGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root })).code === 0
        if (!isDone) return yield* Effect.interrupt
        yield* tryGit(['rebase', '--quit'], { cwd: root })
      })
      return wholeGit(['rebase', ...args], { cwd: root, isSettled, onStopped })
    }),
  )

/** Where `base`, as in `Distance`, is in this repo, and how to get what is new there. */
export const findBranch = Effect.fnUntraced(function* (root: string, base: string) {
  const ref = yield* branchRef(root, base)
  if (ref === null) return yield* new Rejected({ message: `There is no branch ${base} here.` })
  if (ref.startsWith('refs/heads/')) return { ref, fetch: null, kind: 'branch' }
  const remotes = (yield* git(['remote'], { cwd: root })).split('\n').filter(Boolean)
  const remote = remotes.find((name) => base.startsWith(`${name}/`))
  const branch = `refs/heads/${base.slice((remote ?? '').length + 1)}`
  const fetch = remote ? [...FETCH, '--', remote, `+${branch}:${ref}`] : null
  return { ref, fetch, kind: 'remote-tracking branch' }
})

/** By what the commits of a range are known again after an amend or a rebase. */
const marksOf = (root: string, ...range: ReadonlyArray<string>) =>
  Effect.map(
    git(['log', '--no-merges', '--date=raw', '--format=%an <%ae> %ad %s', ...range, '--'], { cwd: root }),
    (said) => said.split('\n').filter(Boolean),
  )
/** Whether `ref` has all that led to `point` in another form, as after a squash, an amend or a rebase. */
const hasAnew = Effect.fnUntraced(function* (root: string, ref: string, point: string) {
  const old = yield* marksOf(root, `${ref}..${point}`)
  if (old.length === 0) return false
  if (yield* addsNothing(root, point, ref)) return true
  const anew = yield* marksOf(root, `${point}..${ref}`)
  // Those of an agent may be from the same second and called the same.
  const count = (all: ReadonlyArray<string>, one: string) => all.filter((it) => it === one).length
  return old.every((one) => count(anew, one) >= count(old, one))
})

/**
 * What a rebase onto `ref` starts after. Commits that came from the noted parent, and that `ref` has in another form,
 * would be repeated on top of that and stop at conflicts. Git's log of the parent knows which those were.
 */
const startOf = Effect.fnUntraced(function* (root: string, branch: string, ref: string) {
  const parent = yield* setting(root, `branch.${branch}.${PARENT}`)
  if (parent === '') return ref
  const known = [ref]
  for (const at of [`refs/heads/${parent}`, `refs/remotes/origin/${parent}`]) {
    // Fails when the parent is gone.
    const point = (yield* tryGit(['merge-base', '--fork-point', at, 'HEAD'], { cwd: root })).stdout.trim()
    if (point !== '' && (yield* hasAnew(root, ref, point))) known.push(point)
  }
  if (known.length === 1) return ref
  // Git takes only one commit, and what the branch has merged from `ref` must stay out as well.
  const parents = [...new Set(known)].flatMap((commit) => ['-p', commit])
  return (yield* git(['commit-tree', `${ref}^{tree}`, ...parents, '-m', 'Known'], { cwd: root })).trim()
})

/** The branch, when it can be updated. */
const readyToUpdate = Effect.fnUntraced(function* (root: string) {
  const status = yield* readStatus(root)
  const stopped = yield* readStopped(root, status)
  if (stopped !== null) return yield* unfinished(stopped)
  if (status.branch === null)
    return yield* new Rejected({ message: 'Check out a branch first: this is a loose commit.' })
  // A merge that stops, or a rebase, would mix them with the changes of others.
  const changed = yield* git(['status', '--porcelain', '-uno', '--ignore-submodules=dirty'], { cwd: root })
  if (changed.trim() !== '') return yield* new Rejected({ message: 'Commit or stash your changes first.' })
  return status.branch
})

/** What there is to fetch, and then the step itself. An agent can commit or switch while the server is slow. */
export const update = Effect.fnUntraced(function* (
  root: string,
  { base, how }: Extract<GitAction, { _tag: 'Update' }>,
) {
  const branch = yield* readyToUpdate(root)
  const { fetch, kind, ref } = yield* findBranch(root, base)
  // As git words it, which would have the whole path of the reference in it.
  const message = `Merge ${kind} '${base}' into ${branch}`
  const join = Effect.gen(function* () {
    const now = yield* readyToUpdate(root)
    if (now !== branch)
      return yield* new Rejected({ message: `This folder is on ${now} by now, so nothing was updated.` })
    if (how === 'merge') {
      yield* refuseLossOfMerge(root, ref, null)
      return untilConflicts(root, mergeIn(root, 'merge', ['merge', '-m', message, ref], base))
    }
    const start = yield* startOf(root, branch, ref)
    yield* refuseLoss(root, ref)
    yield* refuseLossOfRepeat(root, [`${start}..HEAD`])
    return untilConflicts(root, rebaseOnto(root, ['--onto', ref, start], base))
  })
  return { fetched: fetch ? loudGit(fetch, { cwd: root }) : Stream.empty, joined: Stream.unwrap(join) }
})

const stoppedAt = Effect.fnUntraced(function* (root: string) {
  const status = yield* readStatus(root)
  const stopped: Stopped | null = yield* readStopped(root, status)
  if (stopped === null || stopped.kind === 'apply')
    return yield* new Rejected({ message: 'There is nothing to continue or abort by now.' })
  const { commit: before } = yield* readBefore(root, stopped.kind, status)
  return { kind: stopped.kind, conflicted: status.conflicted, before: before ?? 'HEAD' }
})

/** The commit that is being repeated, by the name git gives it meanwhile. */
const PICKED = { rebase: 'REBASE_HEAD', cherryPick: 'CHERRY_PICK_HEAD' } as const

/**
 * Commits what was solved with the message it had, if that has lines with `#`: when git goes on by itself, it takes
 * those for comments. Null when there is no need, or when the message was changed, as in a squash.
 */
const commitSolved = Effect.fnUntraced(function* (root: string, kind: keyof typeof PICKED) {
  const picked = yield* tryGit(['log', '-1', '--format=%B', PICKED[kind], '--'], { cwd: root })
  const message = picked.stdout.trim()
  if (picked.code !== 0 || !/^#/m.test(message)) return null
  const gitDir = yield* gitDirAt(root)
  const proposed = (yield* readNote(gitDir, 'MERGE_MSG'))?.replace(/\n+# Conflicts:(\n#\t.*)+$/, '')
  if (proposed !== message) return null
  // As git does it: a rebase runs no hooks for what was committed before.
  const options = ['--cleanup=whitespace', ...(kind === 'rebase' ? ['--no-verify'] : [])]
  // After a single pick there is nothing left to continue.
  const isDone = Effect.sync(() => kind === 'cherryPick' && !existsSync(join(gitDir, 'sequencer')))
  return { commit: loudGit(['commit', ...options, '-C', PICKED[kind]], { cwd: root }), isDone }
})

/** The commits that a stopped rebase has yet to repeat, as git log takes them. */
const leftToRepeat = Effect.fnUntraced(function* (root: string, before: string) {
  const gitDir = yield* gitDirAt(root)
  // A range would also have what the branch merged from the base, which isn't repeated.
  const todo = yield* readNote(gitDir, 'rebase-merge/git-rebase-todo')
  // One that keeps merges also brings back what it has repeated already, and only names that by a label.
  if (todo !== null && !/^(?:m|merge) /m.test(todo)) {
    const picks = todo.matchAll(/^(?:p|pick|r|reword|e|edit|s|squash|f|fixup) (?:-[Cc] )?(\S+)/gm)
    const commits = [...picks].map(([, commit = '']) => commit)
    return commits.length > 0 ? ['--no-walk', ...commits] : []
  }
  // With `--apply`, git only has them as patches. Stopped by a command, it has no commit that is being repeated.
  const from = (yield* commitAt(root, PICKED.rebase)) ?? (yield* readNote(gitDir, 'rebase-merge/onto'))
  return from === null ? [] : [`${from}..${before}`]
})

export const goOn = Effect.fnUntraced(function* (root: string) {
  const { before, conflicted, kind } = yield* stoppedAt(root)
  if (conflicted.length > 0)
    return yield* new Rejected({ message: `Solve the conflicts first: ${conflicted.join(', ')}` })
  if (kind === 'rebase') {
    const left = yield* leftToRepeat(root, before)
    if (left.length > 0) yield* refuseLossOfRepeat(root, left)
  }
  const { code } = yield* tryGit(['diff', '--cached', '--quiet', 'HEAD', '--'], { cwd: root })
  // When the solution is what was there already, a pick has nothing left to commit, and git asks what to do.
  const isEmpty = code === 0 && (kind === 'cherryPick' || kind === 'revert')
  const rest = untilConflicts(root, loudGit([COMMANDS[kind], isEmpty ? '--skip' : '--continue'], { cwd: root }))
  const solved = code !== 0 && (kind === 'rebase' || kind === 'cherryPick') ? yield* commitSolved(root, kind) : null
  if (solved === null) return rest
  return Stream.concat(
    solved.commit,
    Stream.unwrap(Effect.map(solved.isDone, (isDone) => (isDone ? Stream.empty : rest))),
  )
})

/** For `git merge-tree`: what repeats by itself what git did before it stopped. */
const BROUGHT = {
  merge: ['HEAD', 'MERGE_HEAD'],
  rebase: ['--merge-base=REBASE_HEAD^', 'HEAD', 'REBASE_HEAD'],
  cherryPick: ['--merge-base=CHERRY_PICK_HEAD^', 'HEAD', 'CHERRY_PICK_HEAD'],
  revert: ['--merge-base=REVERT_HEAD', 'HEAD', 'REVERT_HEAD^'],
} as const

/**
 * Aborting also resets files it has nothing to do with. What somebody changed in those goes to the stashes, by the name
 * that this returns.
 */
const stashOthers = Effect.fnUntraced(function* (
  root: string,
  kind: keyof typeof COMMANDS,
  conflicted: ReadonlyArray<string>,
) {
  const names = ['--name-only', '--no-renames', '-z', '--ignore-submodules=all']
  const differing = (...from: ReadonlyArray<string>) =>
    Effect.map(git(['diff', ...names, ...from, '--'], { cwd: root }), (said) => said.split('\0').filter(Boolean))
  const options = ['--write-tree', '--no-messages', '--name-only', '-z']
  const brought = yield* tryGit(['merge-tree', ...options, ...BROUGHT[kind]], { cwd: root })
  // Stopped in a hook, git may only have noted down what it made. Without that either, too much goes to the stashes,
  // which loses nothing.
  const made = Effect.map(
    tryGit(['rev-parse', '--verify', '--quiet', 'AUTO_MERGE^{tree}'], { cwd: root }),
    ({ stdout }) => stdout.trim() || 'HEAD',
  )
  const [tree = yield* made, ...stoppedAt] = brought.stdout.split('\0').filter(Boolean)
  const staged = yield* differing('--cached', 'HEAD')
  // Except in a rebase, git leaves alone what isn't staged.
  const lost = new Set(kind === 'rebase' ? [...staged, ...(yield* differing('HEAD'))] : staged)
  const edited = new Set([...(yield* differing('--cached', tree)), ...(yield* differing(tree))])
  // Once somebody has committed the solution, what is in the file is something else.
  const solved = new Set([...conflicted, ...stoppedAt.filter((path) => staged.includes(path))])
  const others = [...lost].filter((path) => edited.has(path) && !solved.has(path))
  if (others.length === 0) return null
  const rest = [...new Set([...solved, ...staged])].filter((path) => !others.includes(path))
  // `git stash` refuses while there are conflicts.
  const env = { ...(yield* ownIndex(root)), GIT_LITERAL_PATHSPECS: '1' }
  const run = (args: ReadonlyArray<string>, input = '') =>
    Effect.map(git([...QUIET, ...args], { cwd: root, env, input }), (said) => said.trim())
  const nul = (paths: ReadonlyArray<string>) => paths.map((path) => `${path}\0`).join('')
  // Without a path it would reset all.
  if (rest.length > 0) yield* run(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], nul(rest))
  const message = `Before aborting the ${COMMANDS[kind]}`
  const commit = Effect.fnUntraced(function* (...more: ReadonlyArray<string>) {
    return yield* run(['commit-tree', yield* run(['write-tree']), '-m', message, '-p', 'HEAD', ...more])
  })
  // A stash has what was staged as its second parent.
  const index = yield* commit()
  const replaced: Array<string> = []
  for (const path of others) if (yield* Effect.promise(() => isReplaced(root, path))) replaced.push(path)
  const there = others.filter((path) => !replaced.includes(path))
  const take = [
    { args: ['update-index', '--force-remove', '-z', '--stdin'], input: nul(replaced) },
    { args: ['update-index', '--add', '--replace', '--remove', '-z', '--stdin'], input: nul(there) },
  ]
  for (const { args, input } of take) yield* run(args, input)
  yield* run(['stash', 'store', `--message=${message}`, yield* commit('-p', index)])
  // Git won't abort when a file is not as it is staged.
  for (const { args, input } of take) yield* git([...QUIET, ...args], { cwd: root, input })
  return message
}, Effect.scoped)

/**
 * What finds the way back to commits that somebody made meanwhile, once it is aborted: a rebase leaves them out, and so
 * may a pick that failed before. Those that git only repeated don't count.
 */
export const findDropped = Effect.fnUntraced(function* (root: string) {
  const status = yield* readStatus(root)
  const kind = (yield* readStopped(root, status))?.kind ?? 'apply'
  const { commit: before } = yield* readBefore(root, kind, status)
  return Effect.gen(function* () {
    const { branch, commit } = status
    const now = yield* commitAt(root, 'HEAD')
    if (commit === null || now === null) return null
    const elsewhere = ['--branches', '--tags', '--remotes']
    const dropped = yield* marksOf(root, commit, '--not', now, ...elsewhere)
    if (dropped.length === 0) return null
    const known = yield* marksOf(root, ...(before === null ? [] : [before]), ...elsewhere, '--not', commit)
    if (dropped.every((mark) => known.includes(mark))) return null
    const tip = Commit.make(commit)
    const way: WayBack =
      kind === 'rebase' ? { _tag: 'Loose', commit: tip } : { _tag: 'Tip', branch, from: now, to: tip, files: true }
    return way
  })
})

export const abort = Effect.fnUntraced(function* (root: string) {
  const { before, conflicted, kind } = yield* stoppedAt(root)
  yield* refuseLossOfAbort(root, before, kind === 'rebase')
  yield* stashOthers(root, kind, conflicted)
  return loudGit([COMMANDS[kind], '--abort'], { cwd: root })
})
