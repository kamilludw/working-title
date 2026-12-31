import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { Asked } from '../../shared/asked.ts'
import type { ThreadId } from '../../shared/domain.ts'
import { inOrder } from '../../shared/generated.ts'
import { Rejected } from '../../shared/rejected.ts'
import {
  type ChangedFile,
  type ChangedGroup,
  type Changes,
  Commit,
  type Comparison,
  type Distance,
  MAX_COUNTED,
} from '../../shared/rpc/git.ts'
import { addsNothing, countUnpushed, PARENT } from '../worktrees/repo.ts'
import { type Checkpoint, findEarlier, findFirst, findIndex, indexSince, indexWith, ownIndex } from './checkpoints.ts'
import { branchRef, commitAt, git, setting, tryGit } from './git.ts'
import { keepIndex, stampOf } from './keptIndex.ts'
import { readStopped } from './stopped.ts'

const SUBMODULE = '160000'
const STATUSES: Record<string, ChangedFile['status']> = { A: 'added', D: 'deleted', R: 'renamed', U: 'conflicted' }
/** More than this in one group helps nobody, and slows down the window. */
const MAX_FILES = 10_000
export const MAX_FILE_SIZE = 1024 * 1024

export const isBinary = (content: Buffer) => content.subarray(0, 8_000).includes(0)

/** The files in `git diff --raw --numstat -z`. */
export const parseDiff = (output: string): ReadonlyArray<ChangedFile> => {
  const files = new Map<string, ChangedFile>()
  const parts = output.split('\0').values()
  const next = () => parts.next().value ?? ''
  for (let part = next(); part !== ''; part = next()) {
    if (part.startsWith(':')) {
      const [before, after, , , status = ''] = part.slice(1).split(' ')
      const from = status.startsWith('R') ? next() : null
      const path = next()
      // A conflicted file comes twice, first as such.
      if (files.has(path)) continue
      const submodule = before === SUBMODULE || after === SUBMODULE
      files.set(path, { path, from, status: STATUSES[status[0] ?? ''] ?? 'modified', submodule, lines: null })
      continue
    }
    const [added, removed, ...name] = part.split('\t')
    // A renamed file has both names after it.
    if (name[0] === '') next()
    const path = name[0] === '' ? next() : name.join('\t')
    const file = files.get(path)
    if (file && added !== '-') files.set(path, { ...file, lines: { added: Number(added), removed: Number(removed) } })
  }
  return [...files.values()]
}

/** What `git status --porcelain=v2 --branch -z --no-renames` tells that `git diff` doesn't. */
export const parseStatus = (output: string) => {
  const lines = output.split('\0')
  const header = (name: string) => lines.find((line) => line.startsWith(`# branch.${name} `))?.slice(name.length + 10)
  const [oid, head, upstream] = [header('oid'), header('head'), header('upstream')]
  const [, ahead, behind] = /^\+(\d+) -(\d+)$/.exec(header('ab') ?? '') ?? []
  return {
    branch: head === '(detached)' ? null : (head ?? null),
    commit: oid === undefined || oid === '(initial)' ? null : Commit.make(oid),
    upstream:
      upstream === undefined || ahead === undefined
        ? null
        : { from: upstream, ahead: Number(ahead), behind: Number(behind) },
    /** Whether it was on a server, and was deleted there, as after a merge. */
    gone: upstream !== undefined && ahead === undefined,
    // Git names the folder of a repo inside this one, say another worktree, but none of its files are changes here.
    untracked: lines.flatMap((line) => (line.startsWith('? ') && !line.endsWith('/') ? [line.slice(2)] : [])),
    conflicted: lines.flatMap((line) => (line.startsWith('u ') ? [line.split(' ').slice(10).join(' ')] : [])),
  }
}

const askStatus = (root: string, env: Record<string, string> = {}) =>
  git(['status', '--porcelain=v2', '--branch', '-z', '-uall', '--no-renames', '--ignore-submodules=dirty'], {
    cwd: root,
    env,
  })
export const readStatus = (root: string, env: Record<string, string> = {}) =>
  askStatus(root, env).pipe(Effect.map(parseStatus))
/** Whether the repo has anything that isn't committed, new files too. */
export const isDirty = (folder: string) =>
  askStatus(folder).pipe(Effect.map((output) => output.split('\0').some((line) => /^[12u] |^\? .*[^/]$/s.test(line))))

/** The top folder of the repo that `folder` is in, null when it is in none. */
export const findRoot = Effect.fnUntraced(function* (folder: string) {
  const { code, stderr, stdout } = yield* tryGit(['rev-parse', '--show-toplevel', '--show-prefix'], { cwd: folder })
  const [root = '', prefix = ''] = stdout.split('\n')
  if (code === 0) return { root, prefix }
  if (/not a git repository/i.test(stderr)) return null
  return yield* new Rejected({ message: stderr.trim().replace(/^fatal: /, '') })
})

/** The same for what can't do without one. */
export const requireRoot = Effect.fnUntraced(function* (folder: string) {
  const at = yield* findRoot(folder)
  return at?.root ?? (yield* new Rejected({ message: 'This folder is not in a git repository.' }))
})

const DEFAULTS = ['remotes/origin/HEAD', 'remotes/origin/main', 'remotes/origin/master', 'heads/main', 'heads/master']

const nameOfRef = (ref: string) =>
  /^[0-9a-f]{40,}$/.test(ref) ? ref.slice(0, 7) : ref.replace(/^refs\/(heads|remotes)\//, '')

/** Whether the user made the branch of this folder to go on from the work in `base`, as `addWorktree` notes it. */
const isParent = Effect.fnUntraced(function* (root: string, base: string) {
  const { stdout: head } = yield* tryGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root })
  const branch = head.trim().replace(/^refs\/heads\//, '')
  if (branch === '') return false
  return (yield* setting(root, `branch.${branch}.${PARENT}`)) === base.replace(/^origin\//, '')
})

/** What the branch is meant for: `wanted`, or else, or once that has all of it, the repo's main branch. Null when there is no such thing. */
export const findBaseRef = Effect.fnUntraced(function* (root: string, wanted: string | null) {
  const start = wanted === null ? null : ((yield* branchRef(root, wanted)) ?? wanted)
  const known = start !== null && (yield* commitAt(root, start)) !== null
  const goesOn = known && (yield* isParent(root, nameOfRef(start)))
  const refs =
    known && !goesOn
      ? []
      : (yield* git(['for-each-ref', '--format=%(refname) %(symref)', ...DEFAULTS.map((name) => `refs/${name}`)], {
          cwd: root,
        })).split('\n')
  const found = DEFAULTS.map((name) => refs.find((ref) => ref.startsWith(`refs/${name} `))).find(Boolean)
  const [name, target] = found?.split(' ') ?? []
  const main = target || name
  // Git keeps the branch of a server that was merged and deleted there.
  const isOver = goesOn && main !== undefined && (yield* addsNothing(root, start, main))
  const ref = known && !isOver ? start : main
  return ref ? { ref, name: nameOfRef(ref) } : null
})

/** What the branch is compared with, and the last commit that both have. */
const findBase = Effect.fnUntraced(function* (root: string, wanted: string | null) {
  const found = yield* findBaseRef(root, wanted)
  if (!found) return null
  const { name: from, ref: base } = found
  // Also fails when `base` is a remote's default branch that was never fetched.
  const shared = yield* tryGit(['merge-base', '--end-of-options', base, 'HEAD'], { cwd: root })
  if (shared.code !== 0) return null
  const counts = yield* git(['rev-list', '--left-right', '--count', '--end-of-options', `${base}...HEAD`], {
    cwd: root,
  })
  const [behind, ahead] = counts.split('\t').map(Number)
  const distance: Distance = { from, ahead: ahead ?? 0, behind: behind ?? 0 }
  return { commit: Commit.make(shared.stdout.trim()), distance }
})

const countLines = (root: string, path: string) =>
  Effect.promise(async () => {
    const at = join(root, path)
    try {
      const { size } = await lstat(at).then((it) => (it.isFile() ? it : { size: Number.POSITIVE_INFINITY }))
      if (size > MAX_FILE_SIZE) return null
      const content = await readFile(at)
      if (isBinary(content)) return null
      const breaks = content.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 0)
      return { added: breaks + (content.length > 0 && content.at(-1) !== 10 ? 1 : 0), removed: 0 }
    } catch {
      return null
    }
  })

/** What there was before the first commit, by the length of the repo's hashes. Git knows these without storing them. */
const EMPTY_TREES: Readonly<Record<number, string>> = {
  40: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  64: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
}

/** What `git diff` needs after it for a comparison. */
export const comparing = (comparison: Comparison) => {
  switch (comparison._tag) {
    case 'Staged':
      return ['--cached']
    case 'Unstaged':
      return []
    case 'SinceBase':
    case 'SinceMessage':
      return [comparison.commit]
    case 'InCommit':
      return [comparison.parent ?? EMPTY_TREES[comparison.commit.length] ?? '', comparison.commit]
  }
}

/** `env` names an index of our own, as `git diff` notes down in it what it found, whatever `GIT_OPTIONAL_LOCKS` says. */
export const readGroup = Effect.fnUntraced(function* (
  root: string,
  comparison: Comparison,
  env: { readonly GIT_INDEX_FILE: string },
) {
  const options = ['--raw', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty']
  return parseDiff(yield* git(['diff', ...options, ...comparing(comparison), '--'], { cwd: root, env }))
})
/** The files that were moved without git, which then takes the old one for deleted, and doesn't know the new one. */
const readMoved = Effect.fnUntraced(function* (
  root: string,
  comparison: Comparison,
  deleted: ReadonlySet<string>,
  untracked: ReadonlySet<string>,
  index: string,
) {
  if (deleted.size === 0 || untracked.size === 0 || untracked.size > MAX_COUNTED) return []
  const files = yield* readGroup(root, comparison, yield* indexWith(root, [...untracked], index))
  return files.filter(({ from, path }) => from !== null && deleted.has(from) && untracked.has(path))
}, Effect.scoped)
const cut = (files: ReadonlyArray<ChangedFile>) => ({
  files: inOrder(files).slice(0, MAX_FILES),
  unlisted: Math.max(0, files.length - MAX_FILES),
})

/** What a commit changed. */
export const readCommitted = Effect.fnUntraced(function* (
  root: string,
  comparison: Extract<Comparison, { _tag: 'InCommit' }>,
) {
  return { comparison, ...cut(yield* readGroup(root, comparison, yield* ownIndex(root))) } satisfies ChangedGroup
}, Effect.scoped)

/** What changed since a chat's newest message, or since one before it when that was only a question. */
interface Turn {
  readonly thread: ThreadId
  readonly messages: Asked
}
const readSince = Effect.fnUntraced(function* (kept: Checkpoint, conflicted: ReadonlyArray<string>, index: string) {
  const { commit, root } = kept
  const comparison = { _tag: 'SinceMessage', commit: Commit.make(commit) } as const
  const changed = yield* readGroup(root, comparison, yield* indexSince(kept, index))
  // That index knows of no conflicts, and one can leave a file as it was.
  const conflicts = conflicted.map((path): ChangedFile => {
    const file = changed.find((file) => file.path === path) ?? { from: null, submodule: false, lines: null }
    return { ...file, path, status: 'conflicted' }
  })
  const files = [...changed.filter(({ path }) => !conflicted.includes(path)), ...conflicts].sort((a, b) =>
    a.path < b.path ? -1 : 1,
  )
  return { comparison, ...cut(files) } satisfies ChangedGroup
}, Effect.scoped)
const readTurn = Effect.fnUntraced(function* (
  root: string,
  { messages, thread }: Turn,
  conflicted: ReadonlyArray<string>,
  index: string,
) {
  const [newest = [], ...older] = messages
  const kept = yield* findFirst(root, thread, newest)
  if (!kept) return null
  const group = yield* readSince(kept, conflicted, index)
  const earlier = group.files.length === 0 ? yield* findEarlier(root, thread, kept, older.flat()) : null
  const { message } = earlier ?? kept
  return {
    group: earlier ? yield* readSince(earlier, conflicted, index) : group,
    // The request itself, also when its files were only kept with a Go on.
    message: messages.find((ids) => ids.includes(message))?.[0] ?? message,
  }
})

type Status = ReturnType<typeof parseStatus>

/** Where a push takes the branch: to what it follows, to its own name on a server, or nowhere when that is a fork's. */
export const findTarget = Effect.fnUntraced(function* (root: string, branch: string, upstream: Status['upstream']) {
  const merge = yield* setting(root, `branch.${branch}.merge`)
  if (merge.startsWith('refs/pull/')) return 'Fork'
  if (upstream === null) return 'OwnName'
  if (merge === `refs/heads/${branch}`) return 'Upstream'
  // Made from another branch, it follows that one until it has its own. Git only pushes there when it is told to.
  if (!['upstream', 'tracking'].includes(yield* setting(root, 'push.default'))) return 'OwnName'
  const head = yield* tryGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: root })
  const main = ['origin/main', 'origin/master', head.stdout.trim()]
  return main.includes(upstream.from) ? 'OwnName' : 'Upstream'
})

/** How many commits a push would bring. Null when there is nowhere to push to, or git would refuse. */
const countToPush = Effect.fnUntraced(function* (root: string, { branch, commit, gone, upstream }: Status) {
  if (branch === null || commit === null || gone) return null
  const count = yield* countUnpushed(root, commit)
  if (!count) return count
  const target = yield* findTarget(root, branch, upstream)
  return target === 'Fork' || (target === 'Upstream' && upstream?.behind) ? null : count
})

/** Whether the branch was once where its upstream is, and was rewritten since. */
const isReplaced = Effect.fnUntraced(function* (root: string, { branch, upstream }: Status) {
  if (!upstream || upstream.ahead === 0 || upstream.behind === 0) return false
  const { stdout: tip } = yield* tryGit(['rev-parse', '--verify', '--quiet', '@{upstream}'], { cwd: root })
  const past = yield* tryGit(['log', '--walk-reflogs', '--format=%H', `refs/heads/${branch}`, '--'], { cwd: root })
  return past.stdout.split('\n').includes(tip.trim())
})

const readOnce = Effect.fnUntraced(function* (
  folder: string,
  base: string | null,
  scope: 'uncommitted' | 'branch' | Turn,
) {
  const at = yield* findRoot(folder)
  if (at === null) return { changes: { _tag: 'NoRepository' } satisfies Changes, settled: true }
  const { prefix, root } = at
  const index = yield* findIndex(root)
  const began = Date.now()
  const stamp = yield* Effect.promise(() => stampOf(index))
  // One for all of it, so that a file which is staged meanwhile isn't in both lists.
  const env = yield* ownIndex(root, index)
  // A turn is compared in an index made from this one, which would never hear which files are unchanged after all.
  if (typeof scope === 'object') yield* tryGit(['update-index', '-q', '--refresh'], { cwd: root, env })
  const [status, compared] = yield* Effect.all([readStatus(root, env), findBase(root, base)], {
    concurrency: 'unbounded',
  })
  const { branch, commit, conflicted, untracked, upstream } = status
  const stopped = yield* readStopped(root, status)
  const replaced = yield* isReplaced(root, status)

  const conflicts = new Set(conflicted)
  const group = Effect.fnUntraced(function* (comparison: Comparison) {
    const tracked = (yield* readGroup(root, comparison, env))
      .map((file): ChangedFile => (conflicts.has(file.path) ? { ...file, status: 'conflicted' } : file))
      .filter(({ status }) => comparison._tag !== 'Staged' || status !== 'conflicted')
    const added = comparison._tag === 'Staged' ? [] : untracked
    // Git says that a file which it no longer follows was deleted, even when it is still there.
    const present = new Set(added)
    const known = tracked.filter(({ path }) => !present.has(path))
    const deleted = new Set(known.flatMap(({ path, status }) => (status === 'deleted' ? [path] : [])))
    const moved = yield* readMoved(root, comparison, deleted, present, env.GIT_INDEX_FILE)
    const inMoved = new Set(moved.flatMap(({ from, path }) => [from, path]))
    const files = [
      ...known.filter(({ path }) => !inMoved.has(path)),
      ...moved,
      ...added
        .filter((path) => !inMoved.has(path))
        .map((path): ChangedFile => ({ path, from: null, status: 'untracked', submodule: false, lines: null })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1))
    const { files: listed, unlisted } = cut(files)
    const counted =
      added.length > MAX_COUNTED
        ? listed
        : yield* Effect.forEach(
            listed,
            (file) =>
              file.status === 'untracked'
                ? Effect.map(countLines(root, file.path), (lines) => ({ ...file, lines }))
                : Effect.succeed(file),
            { concurrency: 16 },
          )
    return { comparison, files: counted, unlisted }
  })
  const comparisons: ReadonlyArray<Comparison> =
    scope === 'uncommitted'
      ? [{ _tag: 'Staged' }, { _tag: 'Unstaged' }]
      : scope === 'branch' && compared
        ? [{ _tag: 'SinceBase', commit: compared.commit }]
        : []
  const turn = typeof scope === 'object' ? yield* readTurn(root, scope, conflicted, env.GIT_INDEX_FILE) : null
  const groups: ReadonlyArray<ChangedGroup> = turn
    ? [turn.group]
    : yield* Effect.forEach(comparisons, group, { concurrency: 'unbounded' })
  // Last, as it also tells whether all of this is about one commit.
  const [said, unpushed] =
    commit === null
      ? ['', null]
      : yield* Effect.all(
          [git(['log', '-1', '--no-show-signature', '--format=%H%n%B'], { cwd: root }), countToPush(root, status)],
          { concurrency: 2 },
        )
  const [head = '', ...message] = said.split('\n')
  const isSame = stamp === (yield* Effect.promise(() => stampOf(index)))
  if (isSame && stamp !== null)
    yield* Effect.uninterruptible(
      Effect.promise(() => keepIndex(env.GIT_INDEX_FILE, index, stamp, began).catch(() => {})),
    )
  return {
    changes: {
      ...{ _tag: 'Repository', branch, commit, message: message.join('\n').trim(), stopped, prefix },
      upstream: upstream && { ...upstream, replaced },
      unpushed,
      conflicts: conflicted,
      base: compared?.distance ?? null,
      groups: groups.filter(({ files }) => files.length > 0),
      turn: turn?.message ?? null,
    } satisfies Changes,
    settled: (commit === null || head === commit) && isSame,
  }
}, Effect.scoped)

/** The state of the repo at `folder`. `base` is what the user's branch is meant for, if anybody said. */
export const readChanges = Effect.fnUntraced(function* (...asked: Parameters<typeof readOnce>) {
  const first = yield* readOnce(...asked)
  // Somebody staged, committed or merged meanwhile. Only once more: a rebase goes on for long, and is heard of again when it is done.
  return first.settled ? first.changes : (yield* readOnce(...asked)).changes
})
