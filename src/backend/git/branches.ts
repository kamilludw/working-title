import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { Cause, Effect, Option, Schedule, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Branch, BranchAction, BranchEvent, Replaced } from '../../shared/rpc/branches.ts'
import { Commit, type WayBack } from '../../shared/rpc/git.ts'
import type { Exec } from '../Exec.ts'
import { gitDirOf, isFromFork, sharedGitDir } from '../worktrees/head.ts'
import {
  branchFrom,
  defaultBranch,
  FORK,
  forgetFork,
  hasForksCode,
  isIn,
  isStrange,
  noteFork,
  deleteBranch as removeBranch,
} from '../worktrees/repo.ts'
import { dropStash } from './actions.ts'
import { readStatus } from './changes.ts'
import { QUIET } from './checkpoints.ts'
import {
  commitAt,
  git,
  Hookless,
  halfway,
  indexFree,
  inStash,
  loudGit,
  setting,
  tryGit,
  watchHead,
  wholeGit,
} from './git.ts'
import { findBranch, mergeIn, untilConflicts } from './operations.ts'
import { emptyTree, lostTo, lostToStash, NOTHING, refuseLoss, refuseLossOfMerge } from './overwritten.ts'
import { readStopped, unfinished } from './stopped.ts'

type Events = Stream.Stream<BranchEvent, Rejected, Exec>

/** Checking out a big repo. */
const TIMEOUT = 600_000
const MAX_REPLACED = 50
const MAX_SQUASHED = 100

const said = (output: ReturnType<typeof loudGit>) => Stream.map(output, (text): BranchEvent => ({ _tag: 'Said', text }))
const done = <E, R>(way: Effect.Effect<WayBack | null, E, R>) =>
  Stream.fromEffect(Effect.map(way, (way): BranchEvent => ({ _tag: 'Done', way })))
const nothing = done(Effect.succeed(null))
const lines = (output: string) => output.split('\n').filter((line) => line !== '')
const fail = (message: string) => new Rejected({ message })

const readBranch = (root: string) =>
  Effect.map(
    // Not `--short`: that says `heads/x` when there is a tag `x` too.
    tryGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root }),
    ({ stdout }) => stdout.trim().replace(/^refs\/heads\//, '') || null,
  )
const count = (root: string, ...args: ReadonlyArray<string>) =>
  Effect.map(git(['rev-list', '--count', ...args, '--'], { cwd: root }), Number)
/** What servers have, also of pull requests from forks. */
const PUSHED = ['--remotes', '--glob=refs/pull/*']

/** By its name on the server. */
const defaultName = (root: string) => Effect.map(defaultBranch(root), (name) => name?.replace(/^origin\//, '') ?? null)

/** When each branch was last switched to in this folder. */
const readSwitches = Effect.fnUntraced(function* (root: string) {
  // Fails before the first commit.
  const { stdout } = yield* tryGit(
    [
      'log',
      '--walk-reflogs',
      '--max-count=500',
      '--date=unix',
      '--no-show-signature',
      '--format=%gd %gs',
      'HEAD',
      '--',
    ],
    { cwd: root },
  )
  const switches = new Map<string, number>()
  for (const line of lines(stdout)) {
    const [, at, name] = /^HEAD@\{(\d+)\} checkout: moving from .* to (.+)$/.exec(line) ?? []
    // The newest comes first.
    if (name !== undefined && !switches.has(name)) switches.set(name, Number(at) * 1000)
  }
  return switches
})

export const listBranches = Effect.fnUntraced(function* (root: string) {
  const format = '%(refname)%00%(objectname)%00%(committerdate:unix)%00%(worktreepath)%00%(symref)%00%(objecttype)'
  const [output, switches, main, remotes] = yield* Effect.all(
    [
      git(['for-each-ref', `--format=${format}`, 'refs/heads', 'refs/remotes'], { cwd: root }),
      readSwitches(root),
      defaultName(root),
      Effect.map(git(['remote'], { cwd: root }), lines),
    ],
    { concurrency: 'unbounded' },
  )
  const branches: Array<Branch> = []
  const here = new Set<string>()
  // By name, so that the ones here come before those of servers.
  for (const line of lines(output)) {
    const [ref = '', commit = '', committed, path = '', symref, type] = line.split('\0')
    if (symref !== '' || type !== 'commit') continue
    const isRemote = ref.startsWith('refs/remotes/')
    const name = ref.replace(/^refs\/(heads|remotes)\//, '')
    const remote = isRemote ? remotes.find((it) => name.startsWith(`${it}/`)) : undefined
    const short = remote === undefined ? name : name.slice(remote.length + 1)
    if (isRemote && (remote === undefined || here.has(short))) continue
    if (!isRemote) here.add(name)
    branches.push({
      name,
      isRemote,
      commit: Commit.make(commit),
      at: Math.max(Number(committed) * 1000, isRemote ? 0 : (switches.get(name) ?? 0)),
      worktree: path === '' || path === root ? null : { path, gone: !existsSync(path) },
      isDefault: short === main,
    })
  }
  return branches.toSorted((a, b) => b.at - a.at)
})

export const inspectBranch = Effect.fnUntraced(function* (root: string, name: string) {
  const ref = `refs/heads/${name}`
  const commit = yield* commitAt(root, ref)
  if (commit === null) return yield* fail(`There is no branch ${name} any more.`)
  const base = yield* defaultBranch(root)
  const ahead = yield* count(root, commit, `^${base ?? 'HEAD'}`)
  if (ahead === 0 || (base !== null && (yield* isIn(root, commit, base)))) return { unmerged: 0, alone: 0 }
  const others = [`--exclude=${name}`, '--branches', '--tags', ...PUSHED]
  return { unmerged: ahead, alone: yield* count(root, commit, '--not', ...others) }
})

export const findCommit = (root: string, hash: string) =>
  /^[0-9a-f]{4,64}$/i.test(hash) ? commitAt(root, hash) : Effect.succeed(null)

export const countLater = Effect.fnUntraced(function* (root: string, commit: Commit, tip: Commit) {
  const { code } = yield* tryGit(['merge-base', '--is-ancestor', commit, tip], { cwd: root })
  if (code !== 0) return null
  const all = yield* count(root, tip, `^${commit}`)
  return { all, pushed: all - (yield* count(root, tip, `^${commit}`, '--not', ...PUSHED)) }
})

export const listUnpushed = Effect.fnUntraced(function* (root: string, tip: Commit) {
  const page = [`--max-count=${MAX_SQUASHED}`, '--topo-order', '--no-show-signature', '-z']
  const output = yield* git(['log', ...page, '--format=%H%n%P%n%B', tip, '--not', ...PUSHED, '--'], { cwd: root })
  const found = []
  for (const entry of output.split('\0')) {
    const [hash, parents = '', ...message] = entry.split('\n')
    // One of a merge can't be joined with others.
    if (!hash || parents.includes(' ')) break
    found.push({ commit: Commit.make(hash), subject: message[0] ?? '', message: message.join('\n').trim() })
  }
  return found
})

/** The branch here, and its own one on a server, when that is where it is pushed to and may be replaced. */
const findOwn = Effect.fnUntraced(function* (root: string) {
  const branch = yield* readBranch(root)
  if (branch === null) return yield* fail('Check out a branch first: this is a loose commit.')
  const remote = yield* setting(root, `branch.${branch}.remote`)
  const isOwn = (yield* setting(root, `branch.${branch}.merge`)) === `refs/heads/${branch}`
  const seen = isOwn && remote !== '' ? yield* commitAt(root, `refs/remotes/${remote}/${branch}`) : null
  if (seen === null) return yield* fail(`${branch} has no branch of its own on a server.`)
  const head = yield* tryGit(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], { cwd: root })
  if (branch === (yield* defaultName(root)) || head.stdout.trim() === `${remote}/${branch}`)
    return yield* fail(`${branch} is the main branch, which is never forced.`)
  return { branch, remote, seen }
})

export const readReplaced = Effect.fnUntraced(function* (root: string) {
  const { branch, remote, seen } = yield* findOwn(root)
  const tip = yield* commitAt(root, 'HEAD')
  if (tip === null) return yield* fail('There is no commit yet.')
  const [mine, theirs] = [yield* count(root, tip, `^${seen}`), yield* count(root, seen, `^${tip}`)]
  if (mine === 0 || theirs === 0) return yield* fail(`${branch} hasn’t parted from ${remote}/${branch}.`)
  const listed = yield* git(
    ['log', `--max-count=${MAX_REPLACED}`, '--no-show-signature', '--format=%H %s', seen, `^${tip}`, '--'],
    { cwd: root },
  )
  const commits = lines(listed).map((line) => {
    const at = line.indexOf(' ')
    return { commit: Commit.make(line.slice(0, at)), subject: line.slice(at + 1) }
  })
  const from = `${remote}/${branch}`
  return { branch, from, tip, seen, commits, unlisted: theirs - commits.length } satisfies Replaced
})

const forcePush = Effect.fnUntraced(function* (root: string, wanted: string, commit: Commit, seen: Commit) {
  const own = yield* findOwn(root)
  if (own.branch !== wanted) return yield* fail(`${wanted} is no longer checked out here.`)
  const ref = `refs/heads/${wanted}`
  // With a commit to expect, git looks at that one alone, and so does the user before saying yes.
  const lease = [`--force-with-lease=${ref}:${seen}`, '--force-if-includes']
  return loudGit(['push', ...lease, '--', own.remote, `${commit}:${ref}`], { cwd: root }).pipe(
    Stream.mapError((error) =>
      error.message.includes('stale info')
        ? fail(`${own.remote}/${wanted} is not what was last seen of it. Fetch, and look at what is new there.`)
        : error,
    ),
  )
})

/** The last commit, if it is still the one the user saw and nothing waits to be finished. */
const settledAt = Effect.fnUntraced(function* (root: string, tip: Commit) {
  const status = yield* readStatus(root)
  const stopped = yield* readStopped(root, status)
  if (stopped !== null) return yield* unfinished(stopped)
  if (status.commit !== tip) return yield* fail('The last commit has changed since. Nothing was done.')
  return status.branch
})

/** Moves the branch and nothing else, unless somebody moved it meanwhile. */
const moveTip = (root: string, from: Commit, to: Commit, why: string) =>
  git(['update-ref', '-m', why, 'HEAD', to, from], { cwd: root })

const IN_THE_WAY = /(?:local changes to the following files|untracked working tree files) would be .+:\n((?:\t.+\n?)+)/g
/** The files that keep git from switching. */
export const filesInTheWay = (said: string) => [
  ...new Set([...said.matchAll(IN_THE_WAY)].flatMap(([, files = '']) => lines(files).map((file) => file.slice(1)))),
]

/**
 * Whether `source`, the branch whose code comes, is a stranger's. Refuses that in a worktree of the user's: what runs there
 * already, such as an agent with the project's own settings, would get that code.
 */
const bringsForksCode = Effect.fnUntraced(function* (root: string, source: string) {
  if (!(yield* hasForksCode(root, source))) return false
  const isOwnWorktree = yield* Effect.promise(
    async () => (await sharedGitDir(await gitDirOf(root))) !== null && !(await isFromFork(root)),
  )
  if (isOwnWorktree) return yield* fail(`${source} comes from a fork. Open it in a worktree of its own.`)
  return true
})

/** Runs `git switch`. Once the branch is there, a Stop only ends the hooks. */
const checkOut = (root: string, args: ReadonlyArray<string>, name: string) =>
  Stream.unwrap(
    Effect.map(watchHead(root), (isSettled) =>
      wholeGit(args, {
        cwd: root,
        isSettled,
        onStopped: (isThere) => (isThere ? Effect.void : fail(halfway(name))),
      }),
    ),
  )

/**
 * Runs `git switch` to `to`, unless that is where it is. When changes are in its way, `stash` puts them away first, and
 * brings them back if that is no help.
 * `hookless` is for the switch alone, whose hooks come with the branch it goes to.
 */
const switchTo = Effect.fnUntraced(function* (
  root: string,
  args: ReadonlyArray<string>,
  to: string | null,
  name: string,
  stash: boolean,
  hookless = false,
) {
  // Git refuses too, but not the stash before it, which ends a merge. Conflicts without one stay where they are.
  const stopped = yield* readStopped(root, yield* readStatus(root))
  if (stopped !== null && (to !== null || stopped.kind !== 'apply')) return yield* unfinished(stopped)
  const old = yield* commitAt(root, 'HEAD')
  const lost = to === null ? NOTHING : yield* lostTo(root, to)
  // A stash leaves those that git ignores, or deletes them itself.
  const ignored = [...lost.ignored, ...(stash && old !== null ? yield* lostToStash(root) : [])]
  if (ignored.length > 0) return Stream.succeed<BranchEvent>({ _tag: 'Blocked', paths: ignored, ignored: true })
  if (lost.paths.length > 0 && !stash)
    return Stream.succeed<BranchEvent>({ _tag: 'Blocked', paths: lost.paths, ignored: false })
  const branch = yield* readBranch(root)
  const way = Effect.gen(function* () {
    if (branch !== null || old === null) return null
    // Only git's log would still know it.
    const isAlone = (yield* count(root, old, '--not', '--branches', '--tags', ...PUSHED)) > 0
    return isAlone ? ({ _tag: 'Loose', commit: old } satisfies WayBack) : null
  })
  const change = checkOut(root, ['switch', ...args], name).pipe(Stream.provideService(Hookless, hookless))
  const run = Stream.concat(said(change), done(way))
  if (!stash)
    return run.pipe(
      Stream.catch((error) => {
        const paths = filesInTheWay(error.message)
        return paths.length > 0
          ? Stream.succeed<BranchEvent>({ _tag: 'Blocked', paths, ignored: false })
          : Stream.fail(error)
      }),
    )
  const message = `Before switching to ${name}`
  // All worktrees share the stashes, so the newest one may be somebody else's.
  const newest = Effect.map(git(['stash', 'list', '--format=%H %gs'], { cwd: root }), (listed) => {
    const line = lines(listed).find((line) => line.endsWith(`: ${message}`))
    return line === undefined ? null : Commit.make(line.slice(0, line.indexOf(' ')))
  })
  const before = yield* newest
  const push = wholeGit(['stash', 'push', '--include-untracked', `--message=${message}`], {
    cwd: root,
    onStopped: () => fail('Stopped halfway.'),
  })
  /** Whether nothing is left in the stash that belongs here. */
  const bringBack = Effect.gen(function* () {
    const made = yield* newest
    // When only the repo's hook failed, the other branch is there already, where they may not fit.
    if (made === null || made === before || (yield* readBranch(root)) !== branch) return true
    // A stopped git takes a moment to let go.
    yield* Effect.retry(git(['stash', 'apply', '--index', made], { cwd: root, timeout: TIMEOUT }), {
      times: 10,
      schedule: Schedule.spaced('200 millis'),
    })
    yield* Effect.ignore(dropStash(root, made))
    return true
  }).pipe(Effect.orElseSucceed(() => false))
  let isBack = true
  return Stream.concat(said(push), run).pipe(
    // Not after the failure, as quitting the app has no after.
    Stream.onExit((exit) =>
      exit._tag === 'Failure'
        ? Effect.map(bringBack, (is) => {
            isBack = is
          })
        : Effect.void,
    ),
    Stream.catchCause((cause) => {
      if (isBack) return Stream.failCause(cause)
      const why = Option.match(Cause.findErrorOption(cause), { onNone: () => '', onSome: (it) => `${it.message}\n` })
      return Stream.fail(fail(why + inStash(message)))
    }),
  )
})

const switchBranch = Effect.fnUntraced(function* (
  root: string,
  { isRemote, name, stash }: Extract<BranchAction, { _tag: 'Switch' }>,
) {
  const ref = `refs/${isRemote ? 'remotes' : 'heads'}/${name}`
  if (name.startsWith('-') || (yield* commitAt(root, ref)) === null)
    return yield* fail(`There is no branch ${name} any more.`)
  if (!isRemote)
    return yield* switchTo(root, ['--no-guess', name], ref, name, stash, yield* bringsForksCode(root, name))
  const remotes = lines(yield* git(['remote'], { cwd: root }))
  const remote = remotes.find((it) => name.startsWith(`${it}/`)) ?? ''
  const own = name.slice(remote.length + 1)
  return yield* switchTo(root, ['--track', '-c', yield* branchFrom(root, own), ref], ref, own, stash)
})

const newBranch = Effect.fnUntraced(function* (
  root: string,
  { name, start, stash }: Extract<BranchAction, { _tag: 'NewBranch' }>,
) {
  const branch = yield* branchFrom(root, name)
  if ((yield* commitAt(root, `refs/heads/${branch}`)) !== null)
    return yield* fail(`There is a branch ${branch} already.`)
  const args = ['--no-track', '-c', branch]
  const forgetUnlessMade = Effect.gen(function* () {
    if ((yield* commitAt(root, `refs/heads/${branch}`)) === null) yield* forgetFork(root, branch)
  }).pipe(Effect.ignore)
  // Before it is there: it would count as the user's own until then, and language servers would start.
  const noted = (made: Events, isFork: boolean): Events =>
    isFork ? Stream.unwrap(Effect.as(noteFork(root, branch), made)).pipe(Stream.onExit(() => forgetUnlessMade)) : made
  if (start._tag !== 'Base') {
    // It is here already, so there is nothing to refuse.
    const isFork = yield* isStrange(root)
    const from = start._tag === 'At' ? start.commit : null
    return noted(yield* switchTo(root, [...args, ...(from ? [from] : [])], from, branch, stash, isFork), isFork)
  }
  const { fetch, ref } = yield* findBranch(root, start.name)
  const isFork = ref.startsWith('refs/heads/') && (yield* bringsForksCode(root, start.name))
  // Without a network it starts from what was fetched last.
  const fetched =
    fetch === null ? Stream.empty : said(loudGit(fetch, { cwd: root }).pipe(Stream.catch(() => Stream.empty)))
  return Stream.concat(
    fetched,
    noted(
      Stream.unwrap(Effect.andThen(indexFree(root), switchTo(root, [...args, ref], ref, branch, stash, isFork))),
      isFork,
    ),
  )
})

/**
 * Whether a branch gets the same name in other capitals. A disk that ignores those has it already, so git has to be
 * forced, which must not replace another branch. In a folder with other capitals, others may keep the old one.
 */
const isRecased = Effect.fnUntraced(function* (root: string, name: string, branch: string) {
  if (dirname(name) !== dirname(branch)) return false
  const names = lines(yield* git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], { cwd: root }))
  const same = names.filter((other) => other.toLowerCase() === branch.toLowerCase())
  return same.length === 1 && same[0] === name
})

const renameBranch = Effect.fnUntraced(function* (root: string, name: string, to: string) {
  const branch = yield* branchFrom(root, to)
  if ((yield* commitAt(root, `refs/heads/${name}`)) === null) return yield* fail(`There is no branch ${name} any more.`)
  const isOwn = (yield* setting(root, `branch.${name}.merge`)) === `refs/heads/${name}`
  const how = (yield* isRecased(root, name, branch)) ? '-M' : '-m'
  yield* git(['branch', how, '--', name, branch], { cwd: root })
  // Otherwise git wouldn't push it: the one on the server keeps the old name.
  if (isOwn) yield* git(['branch', '--unset-upstream', branch], { cwd: root })
  return null
})

/** Where it is pushed to, what it was made from, and whatever else git forgets with the branch. */
const settingsOf = Effect.fnUntraced(function* (root: string, branch: string) {
  const { stdout } = yield* tryGit(['config', '--local', '-z', '--get-regexp', '^branch\\.'], { cwd: root })
  const start = `branch.${branch}.`
  return stdout.split('\0').flatMap((entry): ReadonlyArray<readonly [string, string]> => {
    const [name = '', ...value] = entry.split('\n')
    const key = name.slice(start.length)
    // Another branch can go on with a dot after the name of this one.
    return name.startsWith(start) && !key.includes('.') ? [[key, value.join('\n')]] : []
  })
})

const deleteBranch = Effect.fnUntraced(function* (root: string, name: string, commit: Commit) {
  if ((yield* commitAt(root, `refs/heads/${name}`)) !== commit)
    return yield* fail(`${name} has changed since. Nothing was deleted.`)
  if (name === (yield* defaultName(root))) return yield* fail(`${name} is the main branch.`)
  const settings = yield* settingsOf(root, name)
  // Git's log may be all that says so, and that goes with the branch.
  if ((yield* hasForksCode(root, name)) && !settings.some(([key]) => key === FORK)) settings.push([FORK, 'true'])
  const pull = yield* removeBranch(root, name)
  return { _tag: 'Deleted', name, commit, settings, pull } satisfies WayBack
})

/** Makes one commit, as the user, that takes back or repeats what another one did. */
const pick = Effect.fnUntraced(function* (root: string, command: 'revert' | 'cherry-pick', commit: Commit) {
  const old = yield* commitAt(root, 'HEAD')
  if (old === null) return yield* fail('There is no commit yet.')
  const branch = yield* settledAt(root, old)
  const parents = (yield* git(['rev-parse', `${commit}^@`], { cwd: root })).trim().split('\n')
  const before = parents[0] || (yield* emptyTree(root))
  if (command === 'revert') yield* refuseLossOfMerge(root, before, commit)
  else yield* refuseLossOfMerge(root, commit, before)
  const kind = command === 'revert' ? 'revert' : 'cherryPick'
  // Of a merge, it is about what that brought into the branch.
  const args = [command, ...(command === 'revert' ? ['--no-edit'] : []), ...(parents.length > 1 ? ['-m', '1'] : [])]
  const unlessEmpty = Effect.fnUntraced(function* (error: Rejected) {
    const status = yield* readStatus(root)
    const { code } = yield* tryGit(['diff', '--cached', '--quiet', 'HEAD', '--'], { cwd: root })
    // Of a pick with nothing left to commit git asks what to do, a revert it just gives up.
    const isStopped = (yield* readStopped(root, status)) !== null
    if (code !== 0 || !(isStopped || /^(nothing|no changes) .*to commit/m.test(error.message))) return yield* error
    yield* tryGit([command, '--skip'], { cwd: root })
    return yield* fail(
      command === 'revert' ? 'Nothing of it is left to revert.' : 'This branch has its changes already.',
    )
  })
  return Stream.concat(
    said(untilConflicts(root, mergeIn(root, kind, [...args, commit], commit.slice(0, 7)))).pipe(
      Stream.catch((error) => Stream.unwrap(Effect.as(unlessEmpty(error), Stream.empty))),
    ),
    done(
      Effect.map(commitAt(root, 'HEAD'), (tip): WayBack | null =>
        tip === null || tip === old ? null : { _tag: 'Tip', branch, from: tip, to: old, files: true },
      ),
    ),
  )
})

const reset = Effect.fnUntraced(function* (root: string, commit: Commit, tip: Commit) {
  const branch = yield* settledAt(root, tip)
  if ((yield* countLater(root, commit, tip)) === null) return yield* fail('This commit is not in the branch.')
  yield* moveTip(root, tip, commit, `reset: moving to ${commit}`)
  return { _tag: 'Tip', branch, from: commit, to: tip, files: false } satisfies WayBack
})

const squash = Effect.fnUntraced(function* (
  root: string,
  { message, oldest, tip }: Extract<BranchAction, { _tag: 'Squash' }>,
) {
  if (message.trim() === '') return yield* fail('Write a message first.')
  const branch = yield* settledAt(root, tip)
  const joined = (yield* listUnpushed(root, tip)).findIndex(({ commit }) => commit === oldest) + 1
  if (joined < 2) return yield* fail('These commits can’t be joined: some are pushed, or a merge.')
  const about = yield* git(['log', '-1', '--no-show-signature', '--format=%an%n%ae%n%aI%n%P', oldest, '--'], {
    cwd: root,
  })
  const [GIT_AUTHOR_NAME = '', GIT_AUTHOR_EMAIL = '', GIT_AUTHOR_DATE = '', parent = ''] = about.split('\n')
  const isSigned = (yield* tryGit(['config', '--type=bool', '--get', 'commit.gpgSign'], { cwd: root })).stdout.trim()
  // Not `git commit`, which would take what is staged along, and run hooks on files that are committed already.
  const made = yield* git(
    [
      'commit-tree',
      `${tip}^{tree}`,
      ...(parent === '' ? [] : ['-p', parent]),
      ...(isSigned === 'true' ? ['-S'] : []),
      '-F',
      '-',
    ],
    { cwd: root, input: `${message.trim()}\n`, env: { GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_AUTHOR_DATE } },
  )
  const commit = Commit.make(made.trim())
  yield* moveTip(root, tip, commit, `squash: ${joined} commits`)
  return { _tag: 'Tip', branch, from: commit, to: tip, files: false } satisfies WayBack
})

const goBack = Effect.fnUntraced(function* (root: string, way: WayBack) {
  switch (way._tag) {
    case 'Tip': {
      const { branch, files, from, to } = way
      if ((yield* settledAt(root, from)) !== branch) return yield* fail('This is another branch now.')
      // Unlike `git reset --keep`, it leaves alone what is staged. It also refuses when most changes would be lost.
      const args = ['switch', ...(branch === null ? ['--detach'] : ['--no-track', '-C', branch]), to]
      if (files) {
        yield* refuseLoss(root, to)
        return Stream.concat(said(checkOut(root, [...QUIET, ...args], to.slice(0, 7))), nothing)
      }
      yield* moveTip(root, from, to, `undo: moving to ${to}`)
      return nothing
    }
    case 'Loose':
      yield* refuseLoss(root, way.commit)
      return Stream.concat(said(checkOut(root, ['switch', '--detach', way.commit], way.commit.slice(0, 7))), nothing)
    case 'Deleted': {
      const { commit, name, pull, settings } = way
      yield* git(['branch', '--no-track', '--', name, commit], { cwd: root })
      for (const [key, value] of settings)
        yield* git(['config', '--local', '--add', `branch.${name}.${key}`, value], { cwd: root })
      // Unless it was fetched again since.
      if (pull) yield* tryGit(['update-ref', pull.ref, pull.commit, ''], { cwd: root })
      return nothing
    }
    case 'Pushed':
      return Stream.concat(said(yield* forcePush(root, way.branch, way.before, way.now)), nothing)
  }
})

const runAny = (root: string, action: BranchAction): Events => {
  switch (action._tag) {
    case 'Switch':
      return Stream.unwrap(switchBranch(root, action))
    case 'NewBranch':
      return Stream.unwrap(newBranch(root, action))
    case 'RenameBranch':
      return done(renameBranch(root, action.name, action.to))
    case 'DeleteBranch':
      return done(deleteBranch(root, action.name, action.commit))
    case 'ForcePush': {
      const { branch, seen, tip } = action
      const push = Effect.gen(function* () {
        const now = yield* readReplaced(root)
        if (now.tip !== tip || now.seen !== seen)
          return yield* fail('The commits have changed since. Nothing was pushed.')
        return said(yield* forcePush(root, branch, tip, seen))
      })
      return Stream.concat(
        Stream.unwrap(push),
        done(Effect.succeed({ _tag: 'Pushed', branch, before: seen, now: tip })),
      )
    }
    case 'Revert':
      return Stream.unwrap(pick(root, 'revert', action.commit))
    case 'CherryPick':
      return Stream.unwrap(pick(root, 'cherry-pick', action.commit))
    case 'Reset':
      return done(reset(root, action.commit, action.tip))
    case 'Squash':
      return done(squash(root, action))
    case 'GoBack':
      return Stream.unwrap(goBack(root, action.way))
  }
}

/** Ends with `Done` or `Blocked`, unless it fails. */
export const runBranchAction = (root: string, action: BranchAction): Events =>
  Stream.unwrap(
    Effect.map(Effect.andThen(indexFree(root), isStrange(root)), (hookless) =>
      Stream.provideService(runAny(root, action), Hookless, hookless),
    ),
  )
