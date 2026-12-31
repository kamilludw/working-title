import { existsSync } from 'node:fs'
import { readFile, realpath, rm, stat } from 'node:fs/promises'
import { uptime } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { Effect, Exit } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { branchIn, type ListedWorktree, type TicketPlace, type WorktreeState } from '../../shared/rpc/worktrees.ts'
import { hasTicket, ticketIn } from '../../shared/ticket.ts'
import { tidyBranch } from '../../shared/tidyBranch.ts'
import { nameSome } from '../../shared/transcript.ts'
import { Exec } from '../Exec.ts'
import { changedUnseen } from '../git/checkpoints.ts'
import { branchRef, commitAt, FETCH, git, Hookless, NO_HOOKS, setting, tryGit } from '../git/git.ts'
import { lostTo, NOTHING } from '../git/overwritten.ts'
import { readNote } from '../git/stopped.ts'
import { readRemotes, remotesIn, repoIn } from '../github/branch.ts'
import { gitDirOf, isFromFork, markAsFork, readHead, topOf } from './head.ts'
import { keepOwn } from './ownCommits.ts'

const FETCH_TIMEOUT = 20_000
const GH_TIMEOUT = 15_000
const STATUS_TIMEOUT = 120_000
/** Checking out or deleting a big repo. */
const FOLDER_TIMEOUT = 600_000

/** What `git worktree list --porcelain -z` says. The first is the main one, unless the repo is bare. */
export const parseWorktrees = (output: string) =>
  output
    .split('\0\0')
    .map((block) =>
      Object.fromEntries(
        block.split('\0').map((line): [string, string] => {
          const [name = '', ...value] = line.split(' ')
          return [name, value.join(' ')]
        }),
      ),
    )
    .flatMap(({ HEAD, bare, branch, locked, worktree }, index) =>
      worktree === undefined || bare !== undefined
        ? []
        : [
            {
              path: worktree,
              branch: branch?.replace('refs/heads/', '') ?? null,
              commit: HEAD ?? '',
              isMain: index === 0,
              /** Why, which may be nothing. Null when it isn't. */
              lock: locked ?? null,
            },
          ],
    )

const mtime = (path: string) =>
  stat(path).then(
    (it) => it.mtimeMs,
    () => 0,
  )
/** By what the last line says: `git gc` writes the file anew in every worktree. */
const loggedAt = (log: string) =>
  readFile(log, 'utf8').then(
    (text) => Number(/> (\d+) [+-]\d+(?:\t.*)?\n?$/.exec(text)?.[1] ?? 0) * 1000,
    () => 0,
  )
/** When something last switched, staged or committed there. */
export const usedAt = async (folder: string) => {
  const dir = await gitDirOf(folder).catch(() => null)
  if (dir === null) return null
  const moments = [loggedAt(join(dir, 'logs/HEAD')), ...['HEAD', 'index'].map((name) => mtime(join(dir, name)))]
  return Math.max(...(await Promise.all(moments))) || null
}

const askPath = (cwd: string, option: string) =>
  tryGit(['rev-parse', option], { cwd }).pipe(Effect.map(({ code, stdout }) => (code === 0 ? stdout.trim() : '')))

/** Of a submodule, git lists the folder in the outer repo's `.git` that has its state, instead of its files. */
const withFiles = Effect.fnUntraced(function* (path: string) {
  if (!path.includes(`${sep}.git${sep}`)) return path
  return (yield* askPath(path, '--show-toplevel')) || path
})

/** The repo that `folder` is a submodule of, and so on. */
const outermost = Effect.fnUntraced(function* (folder: string) {
  for (let at = folder; ; ) {
    const outer = yield* askPath(at, '--show-superproject-working-tree')
    if (outer === '') return at
    at = outer
  }
})

/** The process of the Claude that locked a worktree by going there. It unlocks it when it leaves, but not when it ends. */
const claudeIn = (lock: string | null) => Number(/^claude session .*\(pid (\d+)/.exec(lock ?? '')?.[1] ?? 0)
const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/**
 * Whether git was cut off while it made a worktree, which it keeps locked until all files are there. Only sure when the
 * Mac has started since: any git may be making one now.
 */
const isHalfMade = async ({ lock, path }: { readonly lock: string | null; readonly path: string }) => {
  if (lock !== 'initializing') return false
  // Git makes the folder first, so nobody is at work in one that isn't there.
  if (!existsSync(path)) return true
  const dir = await gitDirOf(path).catch(() => null)
  return dir !== null && (await mtime(join(dir, 'locked'))) < Date.now() - uptime() * 1000
}

const readWorktrees = Effect.fnUntraced(function* (cwd: string) {
  const { code, stdout } = yield* tryGit(['worktree', 'list', '--porcelain', '-z'], { cwd })
  if (code !== 0) return []
  const known = parseWorktrees(stdout)
  for (const it of known) if (it.isMain && existsSync(it.path)) it.path = yield* withFiles(it.path)
  return yield* Effect.promise(() =>
    Promise.all(
      known.map(async (it) => ({
        ...it,
        path: await realpath(it.path).catch(() => it.path),
        isHalfMade: await isHalfMade(it),
      })),
    ),
  )
})

/** The worktrees of the repo at `cwd`, the one used last first. `projects` are folders that have to stay. Empty outside a repo. */
export const listWorktrees = Effect.fnUntraced(function* (cwd: string, projects: ReadonlyArray<string>) {
  const parsed = yield* readWorktrees(cwd)
  const inside = (path: string) => (other: string) => other.startsWith(path + sep)
  const fixedBy = ({ isHalfMade, isMain, lock, path }: (typeof parsed)[number]): ListedWorktree['fixed'] => {
    if (isMain) return 'main'
    if (projects.includes(path)) return 'project'
    if ([...projects, ...parsed.map((other) => other.path)].some(inside(path))) return 'parent'
    // Whether Claude still runs there only counts once the app has stopped its own.
    return lock === null || isHalfMade || claudeIn(lock) ? null : 'locked'
  }
  const listed = yield* Effect.forEach(
    parsed,
    (it) =>
      Effect.gen(function* () {
        return {
          path: it.path,
          branch: it.branch,
          rebasing: it.branch === null ? branchIn(yield* readHead(it.path)) : null,
          commit: it.commit,
          usedAt: yield* Effect.promise(() => usedAt(it.path)),
          gone: !existsSync(it.path),
          fixed: fixedBy(it),
        } satisfies ListedWorktree
      }),
    { concurrency: 16 },
  )
  return listed.toSorted((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0))
})

const LOCAL = 'refs/heads/'
const REMOTE = 'refs/remotes/'

/** The branch that work ends up in: `origin/main`, or `main` without a remote. Null when there is no telling. */
export const defaultBranch = Effect.fnUntraced(function* (cwd: string) {
  const guesses = [`${REMOTE}origin/main`, `${REMOTE}origin/master`, `${LOCAL}main`, `${LOCAL}master`]
  const output = yield* git(['for-each-ref', '--format=%(refname) %(symref)', `${REMOTE}origin/HEAD`, ...guesses], {
    cwd,
  })
  const found = new Map(output.split('\n').map((line) => line.split(' ') as [string, string]))
  const ref = found.get(`${REMOTE}origin/HEAD`) || guesses.find((guess) => found.has(guess))
  return ref?.replace(LOCAL, '').replace(REMOTE, '') ?? null
})

/**
 * The last commit that was made on the branch, also when it is no longer there. Null when it is just new. Forgotten after
 * some months, as git's log is.
 */
const lastOwnCommit = Effect.fnUntraced(function* (cwd: string, branch: string) {
  const log = ['log', '--walk-reflogs', '--format=%H %gs', `${LOCAL}${branch}`, '--']
  for (const line of (yield* tryGit(log, { cwd })).stdout.split('\n')) {
    const [, commit = '', what = ''] = /^(\S+) (.*)$/.exec(line) ?? []
    // A rebase makes the commits anew, unless the base had all of them.
    const onto = /\brebase\b.* onto ([0-9a-f]+)$/.exec(what)?.[1]
    if (/^(commit|cherry-pick|am|squash)\b/.test(what) || (onto && onto !== commit)) return commit
  }
  return null
})

/** Whether merging it would change nothing, as after a squash. */
export const addsNothing = Effect.fnUntraced(function* (cwd: string, commit: string, base: string) {
  const merged = yield* tryGit(['merge-tree', '--write-tree', base, commit], { cwd })
  if (merged.code !== 0) return false
  return merged.stdout.trim() === (yield* git(['rev-parse', `${base}^{tree}`], { cwd })).trim()
})

/** The same, but not when it only changes nothing because the branch took its own work back: then `base` never had that. */
export const isIn = Effect.fnUntraced(function* (cwd: string, commit: string, base: string) {
  if (!(yield* addsNothing(cwd, commit, base))) return false
  // With `base` merged into it there is no telling, and most often that has the work.
  if ((yield* git(['rev-list', '--merges', '--max-count=1', commit, `^${base}`], { cwd })) !== '') return true
  return (yield* tryGit(['diff', '--quiet', '--no-ext-diff', `${base}...${commit}`, '--'], { cwd })).code === 1
})

export interface PushedBranch {
  readonly branch: string
  readonly commit: string
  /** The branch it is meant for, by its name on the remote. */
  readonly base: string
}
type OnGitHub = (branch: PushedBranch) => Effect.Effect<boolean>

/** Whether GitHub merged a pull request with this commit into `base`. */
export const mergedOnGitHub = Effect.fnUntraced(
  function* (cwd: string, { base, branch, commit }: PushedBranch) {
    const exec = yield* Exec
    const { code, stdout } = yield* exec.run(
      'gh',
      [
        'pr',
        'list',
        '--state=merged',
        `--head=${branch}`,
        `--base=${base}`,
        '--limit=5',
        '--json=commits',
        '--jq=.[].commits[].oid',
      ],
      { cwd, timeout: GH_TIMEOUT },
    )
    return code === 0 && stdout.split('\n').includes(commit)
  },
  Effect.orElseSucceed(() => false),
)

/** Whether anything at all can be asked of GitHub here, so that a hundred branches don't each find out. */
export const gitHubWorks = Effect.fnUntraced(
  function* (cwd: string) {
    const exec = yield* Exec
    const { code } = yield* exec.run('gh', ['pr', 'list', '--state=merged', '--limit=1', '--json=number'], {
      cwd,
      timeout: GH_TIMEOUT,
    })
    return code === 0
  },
  Effect.orElseSucceed(() => false),
)

const isMerged = Effect.fnUntraced(function* (
  cwd: string,
  { branch, commit }: ListedWorktree,
  base: string,
  ahead: number,
  onGitHub: OnGitHub,
) {
  if (branch === null || base === branch || base === `origin/${branch}`) return false
  // With nothing ahead, its work may be in the base, or undone.
  const work = ahead === 0 ? yield* lastOwnCommit(cwd, branch) : commit
  if (work === null) return false
  if (ahead === 0 && (yield* tryGit(['merge-base', '--is-ancestor', work, base], { cwd })).code === 0) return true
  if (yield* isIn(cwd, work, base)) return true
  return base.startsWith('origin/') && (yield* onGitHub({ branch, commit: work, base: base.slice('origin/'.length) }))
})

/** The repos inside that git has noted down: submodules, and those that somebody committed without making them one. */
export const listLinks = Effect.fnUntraced(function* (path: string) {
  const entries = (yield* git(['ls-files', '--stage', '-z'], { cwd: path })).split('\0')
  const links = entries
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  return [...new Set(links)].map((link) => join(path, link))
})
/** Those with changes, or with commits or stashes that no server had, or that can’t be read: they go with the worktree. */
const countLinked = Effect.fnUntraced(function* (path: string): Effect.fn.Return<number, Rejected, Exec> {
  let count = 0
  for (const link of yield* listLinks(path)) {
    if (!existsSync(join(link, '.git'))) continue
    const options = { cwd: link, timeout: STATUS_TIMEOUT }
    const status = yield* tryGit(['status', '--porcelain', '--untracked-files=all'], options)
    const own = yield* tryGit(['rev-list', '--max-count=1', '--all', '--not', '--remotes', '--tags'], options)
    if (status.code + own.code !== 0 || status.stdout + own.stdout !== '') count++
    count += yield* Effect.orElseSucceed(countLinked(link), () => 0)
  }
  return count
})

/** How many commits up to `commit` no server has. Null when there is none to have them. */
export const countUnpushed = Effect.fnUntraced(function* (cwd: string, commit: string) {
  const count = Number(yield* git(['rev-list', '--count', commit, '--not', '--remotes', '--glob=refs/pull'], { cwd }))
  return count === 0 || (yield* git(['remote'], { cwd })) !== '' ? count : null
})

const distance = Effect.fnUntraced(function* (cwd: string, base: string, commit: string) {
  const counts = yield* git(['rev-list', '--left-right', '--count', `${base}...${commit}`, '--'], { cwd })
  const [behind = 0, ahead = 0] = counts.trim().split('\t').map(Number)
  return { ahead, behind }
})

/** The files that git put away for the time of a rebase or merge, and only notes in the folder of the worktree. */
const listPutAway = Effect.fnUntraced(function* (path: string) {
  const dir = yield* Effect.promise(() => gitDirOf(path))
  const files: Array<string> = []
  for (const name of ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH']) {
    const commit = yield* readNote(dir, name)
    if (commit === null) continue
    const args = ['diff', '--name-only', '--no-renames', '-z', `${commit}^1`, commit, '--']
    files.push(...(yield* git(args, { cwd: path })).split('\0').filter(Boolean))
  }
  return files
})

type Seen = Omit<WorktreeState, 'ignored'>
/** `cwd` is another folder of the repo, as this one may be gone. `base` is the default branch. */
export const inspect = Effect.fnUntraced(function* (
  cwd: string,
  worktree: ListedWorktree,
  base: string | null,
  onGitHub: OnGitHub,
) {
  const { branch, commit, gone, path } = worktree
  // Said explicitly: a setting can hide new files, and by default a new folder counts as one. The user has to know what goes.
  const status = gone
    ? ''
    : yield* git(
        ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty'],
        {
          cwd: path,
          timeout: STATUS_TIMEOUT,
        },
      )
  const entries = status.split('\0').flatMap((entry) => (entry === '' ? [] : [entry.slice(3)]))
  // Git names the folder of a repo inside, but nothing in it.
  const nested = entries.filter((entry) => entry.endsWith('/')).length
  // Status tells of neither.
  const unseen = gone ? [] : [...(yield* listPutAway(path)), ...(yield* changedUnseen(path))]
  const files = new Set([...entries, ...unseen]).size - nested
  const empty = /^0*$/.test(commit)
  const commits =
    branch !== null || empty
      ? 0
      : Number(yield* git(['rev-list', '--count', commit, '--not', '--branches', '--tags', '--remotes'], { cwd }))
  const repositories = nested + (gone ? 0 : yield* countLinked(path))
  const loss = { files, commits, repositories }
  const none = { loss, ahead: null, behind: null, merged: false }
  if (empty) return { ...none, unpushed: 0, committedAt: null } satisfies Seen
  const committedAt = Number(yield* git(['log', '-1', '--format=%ct', commit, '--'], { cwd })) * 1000
  if (base === null) return { ...none, unpushed: yield* countUnpushed(cwd, commit), committedAt } satisfies Seen
  const { ahead, behind } = yield* distance(cwd, base, commit)
  const noted = yield* notedBase(cwd, branch)
  const merged =
    (yield* isMerged(cwd, worktree, base, ahead, onGitHub)) ||
    (noted !== null &&
      noted !== base &&
      (yield* isMerged(cwd, worktree, noted, (yield* distance(cwd, noted, commit)).ahead, onGitHub)))
  const unpushed = merged ? 0 : yield* countUnpushed(cwd, commit)
  return { loss, ahead, behind, merged, unpushed, committedAt } satisfies Seen
})

/**
 * Asks nothing of GitHub. When git can't tell whether a branch is done, it counts as one to go on with. Nobody can work
 * on the `unfinished` ones, whose worktrees are still being made.
 */
export const findTickets = Effect.fnUntraced(function* (
  cwd: string,
  worktrees: ReadonlyArray<ListedWorktree>,
  unfinished: ReadonlySet<string>,
  keys: ReadonlyArray<string>,
) {
  const open = worktrees.map((worktree) => ({ worktree, branch: worktree.branch ?? worktree.rebasing }))
  const taken = new Set(open.map(({ branch }) => branch))
  const refs = yield* git(['for-each-ref', '--sort=-committerdate', '--format=%(objectname) %(refname)', LOCAL], {
    cwd,
  })
  const others = refs.split('\n').flatMap((line) => {
    const [commit = '', ref = ''] = line.split(' ')
    const branch = ref.slice(LOCAL.length)
    if (branch === '' || taken.has(branch)) return []
    const worktree: ListedWorktree = {
      path: cwd,
      branch,
      rebasing: null,
      commit,
      usedAt: null,
      gone: true,
      fixed: null,
    }
    return [{ worktree, branch }]
  })
  const base = yield* defaultBranch(cwd)
  const isDone = (worktree: ListedWorktree) =>
    inspect(cwd, worktree, base, () => Effect.succeed(false)).pipe(
      Effect.map(({ loss, merged }) => merged && loss.files + loss.repositories === 0),
      Effect.orElseSucceed(() => false),
    )
  // A start on one whose folder is gone is refused, and says why. Without it, the work there would be begun anew.
  const places = [
    ...open.filter(({ worktree }) => !worktree.gone),
    ...others,
    ...open.filter(({ worktree }) => worktree.gone),
  ]
  const found: Array<TicketPlace> = []
  for (const key of keys)
    for (const { branch, worktree } of places) {
      if (branch === null || unfinished.has(branch) || !hasTicket(branch, key) || (yield* isDone(worktree))) continue
      found.push({ key, branch, path: worktree.gone ? null : worktree.path })
      break
    }
  return found
})

export const measure = Effect.fnUntraced(function* (path: string) {
  const exec = yield* Exec
  // It fails when it can't read one of the files, but still counts the others.
  const { stdout } = yield* exec.run('du', ['-sk', path], { cwd: path, timeout: STATUS_TIMEOUT })
  return (Number.parseInt(stdout, 10) || 0) * 1024
})

/** The end of a worktree's folder name: the ticket's key, or else the whole branch. */
export const slugOf = (branch: string) =>
  ticketIn(branch)?.replace('-', '').toLowerCase() ??
  (branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 50)
    .replace(/^-|-$/g, '') ||
    'worktree')

/** `taken`: git also refuses a folder that is gone but still in its list. */
const freeFolder = (parent: string, main: string, branch: string, taken: ReadonlyArray<string>) => {
  const wanted = join(parent, `${basename(main)}-${slugOf(branch)}`)
  let path = wanted
  for (let number = 2; existsSync(path) || taken.includes(path); number++) path = `${wanted}-${number}`
  return path
}

/** The branch the user means, or why it can't get a worktree. */
export const branchFrom = Effect.fnUntraced(function* (cwd: string, input: string) {
  const branch = tidyBranch(input)
  if (branch === '') return yield* new Rejected({ message: 'A branch needs a name.' })
  const { code } = yield* tryGit(['check-ref-format', `${LOCAL}${branch}`], { cwd })
  if (code !== 0 || branch.startsWith('-')) return yield* new Rejected({ message: `${branch} can’t be a branch name.` })
  const open = (yield* listWorktrees(cwd, [])).find((worktree) => worktree.branch === branch)
  if (open?.gone)
    return yield* new Rejected({
      message: `${branch} belongs to the worktree ${basename(open.path)}, whose folder is gone. Remove it on the project’s page first.`,
    })
  if (open) return yield* new Rejected({ message: `${branch} is already open in ${basename(open.path)}.` })
  return branch
})

const exists = (cwd: string, ref: string) =>
  tryGit(['show-ref', '--verify', '--quiet', ref], { cwd }).pipe(Effect.map(({ code }) => code === 0))

/** The line of a failed fetch that says why. A server marks its own. Ssh warns of other things first, and gives its reason last, before git's. */
const reasonIn = (stderr: string) => {
  const lines = stderr
    .split('\n')
    .map((line) => line.replace(/^remote:/, '').trim())
    .filter((line) => /[a-z\d]/i.test(line) && !/^(\*\*|warning:)/i.test(line))
  const end = lines.findIndex((line) => line.startsWith('fatal: Could not read from remote'))
  return lines.find((line) => line.startsWith('ERROR:')) ?? lines[Math.max(0, end - 1)] ?? ''
}
/** Null when the branch is up to date now, or not on the remote at all. Otherwise what went wrong. */
const fetchBranch = (cwd: string, branch: string, remote = 'origin') =>
  tryGit([...FETCH, '--quiet', '--no-tags', '--', remote, `+${LOCAL}${branch}:${REMOTE}${remote}/${branch}`], {
    cwd,
    timeout: FETCH_TIMEOUT,
  }).pipe(
    Effect.map(({ code, stderr }) =>
      code === 0 || stderr.includes("couldn't find remote ref") ? null : reasonIn(stderr),
    ),
    Effect.catch(({ message }) => Effect.succeed(message)),
  )

const hasOrigin = (cwd: string) =>
  Effect.map(tryGit(['remote', 'get-url', 'origin'], { cwd }), ({ code }) => code === 0)

/** Rejects a repo without a commit to start at. A server may have one. */
export const requireStart = Effect.fnUntraced(function* (cwd: string) {
  if ((yield* git(['rev-list', '--all', '--max-count=1'], { cwd })) !== '' || (yield* hasOrigin(cwd))) return
  return yield* new Rejected({
    message:
      'This repo has no commits yet, and a worktree needs one. Make a first commit in Changes, or work in the project folder.',
  })
})

export const FORK = 'hearthside-fork'
/** Notes in the config of a branch made here that it started with a stranger's code. */
export const noteFork = (cwd: string, branch: string) => git(['config', `branch.${branch}.${FORK}`, 'true'], { cwd })
export const forgetFork = (cwd: string, branch: string) =>
  tryGit(['config', '--unset', `branch.${branch}.${FORK}`], { cwd })

/** For a folder that isn't marked yet. */
const hooksOff = (isFork: boolean) => (isFork ? NO_HOOKS : [])

/** Git's log of `ref`, the newest first. Nothing when it keeps none. */
const movesOf = (cwd: string, ref: string) =>
  Effect.map(
    tryGit(['log', '--walk-reflogs', '--no-show-signature', '--format=%H %gs', ref, '--'], { cwd }),
    ({ stdout }) => stdout.split('\n').filter(Boolean),
  )
const commitOf = (move: string) => move.slice(0, move.indexOf(' '))
/** The commits that these went to, and those before them, that no server's branch has. */
const loose = (cwd: string, moves: ReadonlyArray<string>) =>
  moves.length === 0
    ? Effect.succeed([])
    : Effect.map(git(['rev-list', ...new Set(moves.map(commitOf)), '--not', '--remotes', '--'], { cwd }), (list) =>
        list.split('\n').filter(Boolean),
      )
/**
 * Whether git made or moved a branch to what it fetched by itself, as `git fetch origin pull/7/head:pr-7` and
 * `git branch pr-7 FETCH_HEAD` write it, or `git reset FETCH_HEAD`. A branch of a remote is one's own. Only an address
 * can be anybody's.
 */
const isFetchedBranch = (move: string) => {
  if (/^\w+ (?:branch: (?:Created from|Reset to)|reset: moving to) FETCH_HEAD$/.test(move)) return true
  const [, what] = /^\w+ fetch (.*)$/.exec(move) ?? []
  if (what === undefined) return false
  const [from = ''] = what.split(' ').filter((arg) => !/^(?:-|\d+$)/.test(arg))
  return /[:/]/.test(from) || /(?:^|[\s+/])(?:pull|merge-requests)\/\d+\//.test(what)
}

/**
 * Git's log of what was checked out in a folder, and the commits in it that go back to one that was fetched by itself
 * and checked out without a branch, as far as no server's branch has them.
 */
const fetchedIn = Effect.fnUntraced(function* (cwd: string) {
  const moves = yield* movesOf(cwd, 'HEAD')
  const isFetch = (move: string) => /^\w+ (?:checkout: moving from \S+|reset: moving) to FETCH_HEAD\b/.test(move)
  const theirs = new Set(yield* loose(cwd, moves.filter(isFetch)))
  if (theirs.size === 0) return { moves, theirs }
  const since = moves.slice(0, moves.findLastIndex(isFetch) + 1)
  const unpushed = new Set(yield* loose(cwd, since))
  // What an amend or a rebase makes of a stranger's commit has another number, and is still theirs.
  let isTheirs = false
  for (const move of since.reverse()) {
    const commit = commitOf(move)
    if (/^\w+ [^:]*\(start\): /.test(move)) {
      // A rebase first goes to what it puts the commits on, which can be one's own.
      isTheirs ||= theirs.has(commit)
      continue
    }
    const isElsewhere = /^\w+ (?:checkout|reset|undo|[^:]*\(abort\)): /.test(move)
    isTheirs = theirs.has(commit) || (isTheirs && !isElsewhere && unpushed.has(commit))
    if (isTheirs) theirs.add(commit)
  }
  return { moves, theirs }
})

/** The commits of `fetchedIn` that a branch was made of, or set to, while they were checked out without one. */
const takenFrom = Effect.fnUntraced(function* (cwd: string, branchMoves: ReadonlyArray<string>) {
  const starts = branchMoves.filter((move) => /^\w+ branch: (?:Created from|Reset to) HEAD$/.test(move)).map(commitOf)
  if (starts.length === 0) return []
  const { moves, theirs } = yield* fetchedIn(cwd)
  // With a branch, git notes its name there: a branch of one's own can have a commit that a stranger's builds on.
  return starts.filter(
    (commit) => theirs.has(commit) && moves.some((move) => move.includes(` checkout: moving from ${commit} to `)),
  )
})

/**
 * Whether a branch came from a stranger. Git's configuration says so when `noteFork` was there, when it follows a pull request, as
 * `checkOutPullRequest` notes it, or the address of a repo that isn't one of the remotes, as `gh pr checkout` does when
 * you may push there. Git's log says so when it was fetched by itself, or made of a commit that was, and no server's
 * branch has that.
 */
const isStrangers = Effect.fnUntraced(function* (cwd: string, branch: string) {
  const config = yield* readRemotes(cwd)
  if (config.has(`branch.${branch}.${FORK}`) || config.get(`branch.${branch}.merge`)?.startsWith('refs/pull/'))
    return true
  const known = remotesIn(config)
  const isElsewhere = ['remote', 'pushremote'].some((key) => {
    const from = config.get(`branch.${branch}.${key}`) ?? ''
    // The name of a remote has none.
    if (!from.includes(':')) return false
    const repo = repoIn(from)
    return repo !== null && !known.some((remote) => remote.repo === repo)
  })
  if (isElsewhere) return true
  const moves = yield* movesOf(cwd, `${LOCAL}${branch}`)
  const theirs = new Set([...(yield* loose(cwd, moves.filter(isFetchedBranch))), ...(yield* takenFrom(cwd, moves))])
  if (theirs.size === 0) return false
  // Since it was last at a commit that a server's branch has, it holds nothing from before that.
  const unpushed = new Set(yield* loose(cwd, moves))
  const start = moves.findIndex((move) => !unpushed.has(commitOf(move)))
  return moves.slice(0, start < 0 ? undefined : start).some((move) => theirs.has(commitOf(move)))
})

/** Leaves out the hooks in the project folder while they are a stranger's, whatever branch the work is about. */
const withoutTheirHooks = <A, E, R>(work: Effect.Effect<A, E, R>, cwd: string) =>
  Effect.flatMap(isStrange(cwd), (hookless) => Effect.provideService(work, Hookless, hookless))

/** What to say of a new worktree of the user's own. One with a stranger's code never runs hooks, and says so itself. */
const leftOut = (isFork: boolean) =>
  Effect.map(Hookless, (hookless) =>
    hookless && !isFork ? ['Made without git hooks, as a fork’s branch is checked out in the project folder.'] : [],
  )

/**
 * Makes a folder with `branch` in it, which is a new one unless `from` is null. Next to the main one, or to the repo that
 * has that as a submodule: inside, it would be a new folder there. Whose hooks there are is
 * asked again for this, as the fetch before it can take a while.
 */
const checkOut = Effect.fnUntraced(function* (
  cwd: string,
  branch: string,
  from: { readonly options: ReadonlyArray<string>; readonly start: string } | null,
  isFork: boolean,
) {
  const before = hooksOff(isFork)
  const worktrees = yield* listWorktrees(cwd, [])
  const main = worktrees.find(({ fixed }) => fixed === 'main')?.path ?? cwd
  const path = freeFolder(
    dirname(yield* outermost(main)),
    main,
    branch,
    worktrees.map((other) => other.path),
  )
  // Git keeps it locked until all files are there. When stopped, it deletes what it knows of it first, then the files.
  const isComplete = Effect.promise(async () => {
    const dir = await gitDirOf(path).catch(() => null)
    return dir !== null && existsSync(join(dir, 'HEAD')) && !existsSync(join(dir, 'locked'))
  })
  // Git takes the folder away again when it fails, but has no time for that when it is killed.
  const tidy = Effect.gen(function* () {
    if (yield* isComplete) return
    yield* Effect.tryPromise(() => rm(path, { recursive: true, force: true, maxRetries: 3 }))
    yield* tryGit(['worktree', 'remove', '--force', '--force', '--', path], { cwd })
  }).pipe(Effect.ignore)
  const add = Effect.gen(function* () {
    const args = [...before, 'worktree', 'add', '--', path, branch]
    const problem = yield* tryGit(args, { cwd, timeout: FOLDER_TIMEOUT }).pipe(
      Effect.onError(() => tidy),
      Effect.map(({ code, stderr }) => (code === 0 ? null : { hook: 'failed.\n', why: stderr.trim() })),
      Effect.catch(({ message }) => Effect.succeed({ hook: 'did not finish. ', why: message })),
    )
    // With all files there, only the repo's checkout hook went wrong.
    if (problem !== null && !(yield* isComplete))
      return yield* new Rejected({ message: problem.why || 'git worktree add failed.' })
    return {
      path: yield* Effect.promise(() => realpath(path)),
      notices: [
        ...(yield* leftOut(isFork)),
        ...(problem === null ? [] : [`The checkout hook ${problem.hook}${problem.why}`]),
      ],
    }
  })
  if (from === null) return yield* add
  const start = yield* commitAt(cwd, from.start)
  // Left behind, it would count as one that was there already: the user's own, with the default base.
  const forget = Effect.gen(function* () {
    if (yield* isComplete) return
    if (start === null || (yield* commitAt(cwd, `${LOCAL}${branch}`)) !== start) return
    yield* git([...before, 'branch', '-D', '--', branch], { cwd })
  }).pipe(Effect.ignore)
  // By itself, as `worktree add -b` doesn't tell whether the branch was there already when it fails.
  return yield* Effect.acquireUseRelease(
    git([...before, 'branch', ...from.options, '--', branch, from.start], { cwd }),
    () => add,
    (_, exit) => (Exit.isSuccess(exit) ? Effect.void : forget),
  )
}, withoutTheirHooks)

/** Where a new branch starts. `isFork`: whether the code there is, or may be, a stranger's. */
export type StartAt =
  | { readonly _tag: 'Commit'; readonly commit: string; readonly isFork: boolean }
  /** Named as in `listBranches`. */
  | { readonly _tag: 'Branch'; readonly name: string }

/** Notes in the config of a branch which one it goes on from, until the main branch has all of that. */
export const PARENT = 'hearthside-parent'

const onServer = (name: string) => name.replace(/^origin\//, '')

/** Null when nobody noted it, as for a start that only exists here, or when it is gone. */
const notedBase = Effect.fnUntraced(function* (cwd: string, branch: string | null) {
  if (branch === null) return null
  const { code, stdout } = yield* tryGit(['config', '--get', `branch.${branch}.gh-merge-base`], { cwd })
  const base = `origin/${stdout.trim()}`
  return code === 0 && (yield* exists(cwd, `${REMOTE}${base}`)) ? base : null
})

/** What a branch is meant for: the one it started from, as `addWorktree` or gh notes it, or else the default one. */
export const baseOf = Effect.fnUntraced(function* (cwd: string, branch: string | null) {
  const noted = yield* notedBase(cwd, branch)
  if (noted === null) return yield* defaultBranch(cwd)
  const here = onServer(noted)
  const [own, parent] = [`${LOCAL}${branch}`, `${LOCAL}${here}`]
  if (!(yield* exists(cwd, own)) || !(yield* exists(cwd, parent))) return noted
  // Commits of the parent that aren't pushed can have come along, and aren't the branch's own.
  const [toHere, toServer] = yield* Effect.all([distance(cwd, parent, own), distance(cwd, `${REMOTE}${noted}`, own)])
  return toHere.ahead < toServer.ahead ? here : noted
})

/** Whether a branch has a stranger's code, by itself or by the worktree it is open in. */
export const hasForksCode = Effect.fnUntraced(function* (cwd: string, branch: string) {
  if (yield* isStrangers(cwd, branch)) return true
  const folder = yield* openIn(cwd, branch)
  return folder !== undefined && (yield* Effect.promise(() => isFromFork(folder.path)))
})

/** The branch whose code a folder has, as a full reference. While a rebase is stopped, git only notes which that is. */
export const readCodeOf = Effect.fnUntraced(function* (folder: string) {
  // Not `readHead`: a project can be a folder inside the repo.
  const head = yield* tryGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: folder })
  if (head.code === 0) return head.stdout.trim()
  const gitDir = yield* tryGit(['rev-parse', '--absolute-git-dir'], { cwd: folder })
  if (gitDir.code !== 0) return null
  const note = (name: string) => readNote(gitDir.stdout.trim(), `${name}/head-name`)
  return (yield* note('rebase-merge')) ?? (yield* note('rebase-apply'))
})

/**
 * Whether the commit that is checked out without a branch goes back to one that was fetched by itself, as with
 * `git checkout FETCH_HEAD`, and that no server's branch has.
 */
const isFetched = Effect.fnUntraced(function* (cwd: string) {
  const { moves, theirs } = yield* fetchedIn(cwd)
  if (theirs.size === 0) return false
  const last = moves.findIndex((move) => /^\w+ checkout: /.test(move))
  // Also what was here before an amend or a rebase.
  const here = last < 0 ? moves : moves.slice(0, last + 1)
  return (yield* loose(cwd, here)).some((commit) => theirs.has(commit))
})

/**
 * Whether the code in a folder is a stranger's: by its mark, or by the branch or commit there. The main checkout never
 * has the mark.
 */
export const isStrange = Effect.fnUntraced(function* (folder: string) {
  // A project can be a folder inside the repo.
  if (yield* Effect.promise(() => topOf(folder).then(isFromFork))) return true
  const branch = yield* readCodeOf(folder)
  if (!branch?.startsWith(LOCAL)) return yield* isFetched(folder)
  return yield* hasForksCode(folder, branch.slice(LOCAL.length))
})

/** Whether a commit of the past is a stranger's: no server has it, nor any branch of the user's own. */
export const isStrangeCommit = Effect.fnUntraced(function* (cwd: string, commit: string) {
  const listed = yield* git(['for-each-ref', `--contains=${commit}`, '--format=%(refname)', LOCAL, REMOTE], { cwd })
  for (const ref of listed.split('\n').filter((ref) => ref !== ''))
    if (!ref.startsWith(LOCAL) || !(yield* hasForksCode(cwd, ref.slice(LOCAL.length)))) return false
  return true
})

/**
 * The same as `isStrange` for agents, which start in any folder. When git can't say, what was known before counts. Without that it is a
 * stranger's: the agent then only lacks the project's own settings.
 */
export const seemsStrange = (folder: string, before = true) => Effect.orElseSucceed(isStrange(folder), () => before)

/** The branch to start at: as it is on the remote, unless the one here has commits that it lacks. */
const readStart = Effect.fnUntraced(function* (cwd: string, name: string) {
  const short = onServer(name)
  const remote = `origin/${short}`
  const [isHere, isThere] = yield* Effect.all([exists(cwd, `${LOCAL}${short}`), exists(cwd, `${REMOTE}${remote}`)])
  const range = [`${LOCAL}${short}`, `^${REMOTE}${remote}`]
  if (isThere && !(isHere && (yield* git(['rev-list', '--max-count=1', ...range, '--'], { cwd })) !== ''))
    return { base: remote, isThere, isFork: false }
  // Of another server.
  if (!isHere && !(yield* exists(cwd, `${REMOTE}${name}`)))
    return yield* new Rejected({ message: `There is no branch ${name} here.` })
  if (!isHere) return { base: name, isThere, isFork: false }
  return { base: short, isThere, isFork: yield* hasForksCode(cwd, short) }
})

/**
 * Makes a folder next to the main one with `branch` in it. A new branch starts at `from`, or else at the default one, as
 * it is on the remote now.
 */
export const addWorktree = Effect.fnUntraced(function* (
  cwd: string,
  branch: string,
  onAdd: Effect.Effect<void>,
  from: StartAt | null = null,
) {
  const isLocal = yield* exists(cwd, `${LOCAL}${branch}`)
  const known = yield* defaultBranch(cwd)
  const main = known?.startsWith('origin/') ? [known] : []
  const wanted = new Set([...main, ...(from?._tag === 'Branch' ? [from.name] : []), branch].map(onServer))
  // One after the other: two at once can get in each other's way.
  const failed =
    isLocal || !(yield* hasOrigin(cwd)) ? [] : yield* Effect.forEach(wanted, (name) => fetchBranch(cwd, name))
  const problem = failed.find((reason) => reason !== null)
  const isRemote = yield* exists(cwd, `${REMOTE}origin/${branch}`)
  // Its files would be others than those that the chat goes on with.
  if (from?._tag === 'Commit' && (isLocal || isRemote))
    return yield* new Rejected({ message: `The branch ${branch} is there already. Choose another name.` })
  const chosen = from?._tag === 'Branch' && !isLocal && !isRemote ? yield* readStart(cwd, from.name) : null
  const base = chosen?.base ?? (yield* baseOf(cwd, branch))
  const baseRef = base === null ? null : ((yield* branchRef(cwd, base)) ?? base)
  const isFork =
    chosen?.isFork || (from?._tag === 'Commit' && from.isFork) || (isLocal && (yield* isStrangers(cwd, branch)))

  // One that was there already doesn't start with it.
  const isNoted = isFork && !isLocal && !isRemote
  const forgetUnlessMade = Effect.gen(function* () {
    if (!(yield* exists(cwd, `${LOCAL}${branch}`))) yield* forgetFork(cwd, branch)
  }).pipe(Effect.ignore)

  yield* onAdd
  // Before it is there: whatever ends this halfway, it must not count as the user's own.
  if (isNoted) yield* noteFork(cwd, branch)
  const { notices, path } = yield* checkOut(
    cwd,
    branch,
    isLocal
      ? null
      : isRemote
        ? { options: ['--track'], start: `origin/${branch}` }
        : { options: ['--no-track'], start: from?._tag === 'Commit' ? from.commit : (baseRef ?? 'HEAD') },
    isFork,
  ).pipe(Effect.onError(() => (isNoted ? forgetUnlessMade : Effect.void)))
  if (isFork) yield* Effect.promise(() => markAsFork(path))
  // What a pull request goes into, also for gh. It has to be there.
  if (chosen?.isThere) yield* git(['config', `branch.${branch}.gh-merge-base`, onServer(chosen.base)], { cwd })
  // One without anything of its own, such as a new release, would look merged from the start.
  if (chosen?.isThere && baseRef !== null && known !== null && !(yield* addsNothing(cwd, baseRef, known)))
    yield* git(['config', `branch.${branch}.${PARENT}`, onServer(chosen.base)], { cwd })
  const stale = problem === undefined ? [] : [`Could not fetch, so this starts from what was fetched last. ${problem}`]
  return { worktree: { path, base }, isFork, notices: [...stale, ...notices] }
}, withoutTheirHooks)

export interface PullRequestSource {
  readonly number: number
  /** Where the pull request is, not the fork it may come from. */
  readonly remote: string
  readonly base: string
  readonly head: string
  readonly isFork: boolean
}

/** The worktree that has a branch checked out. */
const openIn = (cwd: string, branch: string) =>
  Effect.map(listWorktrees(cwd, []), (all) => all.find((worktree) => worktree.branch === branch && !worktree.gone))

/** What `fetchPull` found. */
interface Latest {
  readonly pull: string
  readonly commit: string
  /** What the pull request is known to have had before. */
  readonly had: ReadonlyArray<string>
  readonly safely: ReadonlyArray<string>
}
const fetchPull = Effect.fnUntraced(function* (
  cwd: string,
  { head, isFork, number, remote }: Pick<PullRequestSource, 'head' | 'isFork' | 'number' | 'remote'>,
) {
  if (!isFork) yield* fetchBranch(cwd, head, remote)
  // Always this one: once merged, the branch itself may be gone, and what is here of it be old.
  const pull = `refs/pull/${number}/head`
  const readPull = Effect.map(tryGit(['rev-parse', '--verify', '--quiet', pull], { cwd }), ({ stdout }) =>
    stdout.trim(),
  )
  const previous = yield* readPull
  yield* git([...FETCH, '--quiet', '--no-tags', '--', remote, `+${pull}:${pull}`], { cwd, timeout: FOLDER_TIMEOUT })
  const [commit, safely] = [yield* readPull, hooksOff(isFork)]
  // Whatever stops this before a checkout is moved, the next time it has to be known as what that was at.
  if (previous !== '') yield* git([...safely, 'update-ref', pull, previous], { cwd })
  const tips = isFork ? [] : (yield* movesOf(cwd, `${REMOTE}${remote}/${head}`)).map(commitOf)
  // GitHub moves `pull` a while after a push, and no more once closed: what the branch has may then be newer.
  return { pull, commit, had: [previous, ...(tips[0] === commit ? tips : [])], safely } satisfies Latest
})

/** A pull request can have taken in what is new there, which must not look like its own change (`heldBack.ts`). */
const fetchMain = Effect.fnUntraced(function* (cwd: string, fetched: string | null = null) {
  const main = yield* defaultBranch(cwd)
  if (main?.startsWith('origin/') && main !== fetched) yield* fetchBranch(cwd, onServer(main))
})

/**
 * Moves a checkout to `commit`, if that loses nothing and mixes with nothing. Otherwise says why not. A checkout at
 * what the pull request once `had` has nothing of its own, also when that was rebased since.
 */
const update = Effect.fnUntraced(function* (path: string, { commit, had, pull, safely }: Latest) {
  const readHead = Effect.map(git(['rev-parse', 'HEAD'], { cwd: path }), (sha) => sha.trim())
  const isThere = Effect.as(git([...safely, 'update-ref', pull, commit], { cwd: path }), [])
  const head = yield* readHead
  if (head === commit) return yield* isThere
  const isClean = (yield* git(['status', '--porcelain'], { cwd: path, timeout: STATUS_TIMEOUT })) === ''
  const how = had.includes(head) ? ['reset', '--quiet', '--keep'] : ['merge', '--quiet', '--ff-only']
  // Status doesn't tell of what git ignores, and git replaces that without a word.
  const { paths } = isClean ? yield* lostTo(path, commit) : NOTHING
  // Looking takes a while, and `reset` would drop a commit that an agent made meanwhile.
  if (isClean && paths.length === 0 && (yield* readHead) === head)
    yield* tryGit([...safely, ...how, commit], { cwd: path, timeout: FOLDER_TIMEOUT })
  // With commits of its own on top, git has nothing to do and is content.
  if ((yield* readHead) === commit) return yield* isThere
  const own = paths.length === 0 ? 'work' : nameSome(paths)
  return [`This folder has ${own} of its own, so it is not at the pull request’s latest commit, ${commit.slice(0, 7)}.`]
})

/**
 * A folder with the latest commit of a pull request: the one that has its branch already, or else a new one. Of a
 * fork, the branch gets a name of our own and follows `refs/pull`, as with `gh pr checkout`.
 */
export const checkOutPullRequest = Effect.fnUntraced(function* (
  cwd: string,
  source: PullRequestSource,
  onAdd: Effect.Effect<void>,
) {
  const { base, head, isFork, number, remote } = source
  const stale = yield* fetchBranch(cwd, base, remote)
  const latest = yield* fetchPull(cwd, source)
  yield* fetchMain(cwd, `${remote}/${base}`)
  const { pull } = latest
  const isOurs = !isFork && (yield* exists(cwd, `${REMOTE}${remote}/${head}`))
  const branch = isOurs ? head : `pr-${number}-${head}`

  yield* onAdd
  const open = yield* openIn(cwd, branch)
  const isKnown = open !== undefined || (yield* exists(cwd, `${LOCAL}${branch}`))
  // Before it is there, as in `addWorktree`.
  if (!isOurs) {
    yield* git(['config', `branch.${branch}.remote`, remote], { cwd })
    yield* git(['config', `branch.${branch}.merge`, pull], { cwd })
  }
  const { notices, path } = open
    ? { path: open.path, notices: [] }
    : yield* checkOut(
        cwd,
        branch,
        isKnown
          ? null
          : { options: [isOurs ? '--track' : '--no-track'], start: isOurs ? `${remote}/${head}` : latest.commit },
        isFork,
      )
  if (isFork) yield* Effect.promise(() => markAsFork(path))
  return {
    worktree: { path, base: `${remote}/${base}` },
    /** As `readCodeOf` has it. */
    code: `${LOCAL}${branch}`,
    isNew: open === undefined,
    notices: [
      ...(stale === null ? [] : [`Could not fetch ${base}, so it may be older here. ${stale}`]),
      ...notices,
      // Asked again for this too: `checkOut` does so only for itself, and not at all for one that is open.
      ...(yield* withoutTheirHooks(update(path, latest), cwd)),
    ],
  }
}, withoutTheirHooks)

/** Brings the latest commit of a pull request to `root`, where its `branch` is checked out, or says why not. */
export const catchUp = Effect.fnUntraced(function* (
  root: string,
  branch: string,
  source: Parameters<typeof fetchPull>[1],
) {
  const latest = yield* fetchPull(root, source)
  yield* fetchMain(root)
  // Fetching takes a while, and an agent can switch meanwhile.
  const { stdout } = yield* tryGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root })
  if (stdout.trim() !== `${LOCAL}${branch}`)
    return yield* new Rejected({ message: `${branch} is no longer checked out here. Nothing was changed.` })
  const [why] = yield* update(root, latest)
  if (why !== undefined) return yield* new Rejected({ message: why })
}, withoutTheirHooks)

/** What `inspect` found must be known to the user. With repos inside git wants force, also when they are clean. */
export const removeWorktree = Effect.fnUntraced(function* (cwd: string, path: string, force: boolean) {
  const found = (yield* readWorktrees(cwd)).find((other) => other.path === path)
  const claude = claudeIn(found?.lock ?? null)
  if (claude && isRunning(claude)) return yield* new Rejected({ message: 'Claude still runs there.' })
  if (claude || found?.isHalfMade) yield* git(['worktree', 'unlock', '--', path], { cwd })
  yield* keepOwn(path)
  const isForced = force || (existsSync(path) && (yield* listLinks(path)).length > 0)
  yield* git(['worktree', 'remove', ...(isForced ? ['--force'] : []), '--', path], {
    cwd,
    timeout: FOLDER_TIMEOUT,
  })
})

/** Whether a branch follows `pull`, or a branch or checkout has commits that only it says are on a server. */
const isNeeded = Effect.fnUntraced(function* (cwd: string, pull: string) {
  const follows = yield* tryGit(['config', '--get-regexp', '^branch\\..*\\.merge$', `^${pull}$`], { cwd })
  if (follows.code === 0) return true
  const heads = (yield* readWorktrees(cwd)).map(({ commit }) => commit)
  const count = (...others: ReadonlyArray<string>) =>
    tryGit(['rev-list', '--count', pull, '--not', '--remotes', ...others, '--'], { cwd })
  const [all, rest] = yield* Effect.all([count(), count('--branches', ...heads)])
  // It fails for a worktree without a commit.
  return rest.code !== 0 || rest.stdout !== all.stdout
})

/**
 * Forced, as git doesn't see that a squashed branch is merged. What `fetchPull` got for it goes too, once nothing needs
 * it, or a stranger's commits would stay in `git log --all` for good. Returns what that was.
 */
export const deleteBranch = Effect.fnUntraced(function* (cwd: string, branch: string) {
  const ref = yield* setting(cwd, `branch.${branch}.merge`)
  const commit = /^refs\/pull\/\d+\/head$/.test(ref) ? yield* commitAt(cwd, ref) : null
  yield* keepOwn(cwd)
  yield* git(['branch', '-D', '--', branch], { cwd })
  // The branch is gone by now, so not being able to look is no failure.
  if (commit === null || (yield* Effect.orElseSucceed(isNeeded(cwd, ref), () => true))) return null
  const { code } = yield* tryGit(['update-ref', '-d', ref, commit], { cwd })
  return code === 0 ? { ref, commit } : null
}, withoutTheirHooks)
