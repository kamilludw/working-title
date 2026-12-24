import { cp, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import type { ItemId, PathChange, ThreadId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { git, tryGit } from './git.ts'

const refsOf = (thread: ThreadId) => `refs/hearthside/${thread}`
/** Item ids come from agents too, so they may hold anything. */
const refOf = (thread: ThreadId, message: ItemId) => `${refsOf(thread)}/${Buffer.from(message).toString('hex')}`

/** Bigger files that git doesn't know yet, such as a database dump, would make every message slow. */
const MAX_NEW_FILE = 10 * 1024 * 1024
const WHO = Object.fromEntries(
  ['AUTHOR', 'COMMITTER'].flatMap((role) => [
    [`GIT_${role}_NAME`, 'Hearthside'],
    [`GIT_${role}_EMAIL`, 'hearthside@localhost'],
  ]),
)
/** The user's hooks are for the user's commits. */
export const QUIET = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const paths = (output: string) => output.split('\0').filter((path) => path !== '')

/** The message of a checkpoint's commit: all worktrees of a repo see each other's. */
const About = Schema.fromJsonString(Schema.Struct({ root: Schema.String, leftOut: Schema.Array(Schema.String) }))
const readAbout = Schema.decodeUnknownEffect(About)

/** Whether putting back `path` would touch one of these files or folders. */
const touches = (path: string, leftOut: ReadonlyArray<string>) =>
  leftOut.some((other) => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`))

/** The top folder of the repo around `cwd`, or null without one or before its first commit. */
const findRoot = Effect.fnUntraced(function* (cwd: string) {
  const { code, stdout } = yield* tryGit(['rev-parse', '--show-toplevel', 'HEAD'], { cwd })
  return code === 0 ? (stdout.split('\n')[0] ?? null) : null
})

/** An index of our own, so that what the user has staged stays as it is. */
export const ownIndex = (root: string) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), 'hearthside-index-'))),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    )
    const index = join(dir, 'index')
    const theirs = yield* git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: root })
    // A copy knows which files are unchanged, so that git needn't read them all. It has to look as old as it is: git
    // only doubts files that changed in the same second as the index.
    yield* Effect.promise(() => cp(theirs.trim(), index, { preserveTimestamps: true }).catch(() => {}))
    return { GIT_INDEX_FILE: index, ...WHO }
  })

/** Commits everything in the folder, except what git ignores and other repos in it, without the user's branch or index noticing. */
const snapshot = Effect.fnUntraced(function* (root: string) {
  const env = yield* ownIndex(root)
  const untracked = paths(yield* git(['ls-files', '-oz', '--exclude-standard'], { cwd: root, env }))
  const leftOut = yield* Effect.promise(async () => {
    const sizes = await Promise.all(untracked.map((path) => stat(join(root, path)).catch(() => null)))
    return untracked.flatMap((path, index) => {
      // Only another repo is listed as a folder. Git keeps none of its files, and fails on one without a commit.
      if (path.endsWith('/')) return [path.slice(0, -1)]
      return (sizes[index]?.size ?? 0) > MAX_NEW_FILE ? [path] : []
    })
  })
  yield* git([...QUIET, 'add', '-A', '--', ':/', ...leftOut.map((path) => `:(top,exclude,literal)${path}`)], {
    cwd: root,
    env,
    timeout: 20_000,
  })
  const tree = (yield* git(['write-tree'], { cwd: root, env })).trim()
  const head = (yield* git(['rev-parse', 'HEAD'], { cwd: root })).trim()
  const input = JSON.stringify({ root, leftOut } satisfies typeof About.Type)
  const commit = yield* git([...QUIET, 'commit-tree', tree, '-p', head, '-F', '-'], { cwd: root, env, input })
  return { commit: commit.trim(), leftOut }
}, Effect.scoped)

/** Remembers how the files were before a message. Does nothing outside git. */
export const saveCheckpoint = Effect.fn('saveCheckpoint')(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const root = yield* findRoot(cwd)
  if (root === null) return
  const { commit } = yield* snapshot(root)
  yield* git([...QUIET, 'update-ref', refOf(thread, message), commit], { cwd: root })
})

const find = Effect.fnUntraced(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const root = yield* findRoot(cwd)
  const { code, stdout } = root
    ? yield* tryGit(['rev-parse', '--verify', '--quiet', refOf(thread, message)], { cwd: root })
    : { code: 1, stdout: '' }
  const notKept = new Rejected({ message: 'The files of that moment were not kept, or are of another folder.' })
  if (root === null || code !== 0) return yield* notKept
  const commit = stdout.trim()
  const text = (yield* git(['log', '-1', '--format=%B', commit], { cwd: root })).trimEnd()
  // Older ones only have the path of a file that was left out, if any.
  const about = yield* Effect.orElseSucceed(readAbout(text), () => ({ root, leftOut: paths(text) }))
  if (about.root !== root) return yield* notKept
  return { root, commit, leftOut: about.leftOut }
})

interface Snapshot {
  readonly commit: string
  readonly leftOut: ReadonlyArray<string>
}

const KINDS: Readonly<Record<string, PathChange['kind']>> = { A: 'add', D: 'delete' }
/** Without what either left out: how that was then, or is now, is not known. */
const changesBetween = Effect.fnUntraced(function* (root: string, from: Snapshot, to: Snapshot) {
  const args = ['diff', '--no-renames', '--ignore-submodules=all', '--name-status', '-z', from.commit, to.commit]
  const fields = paths(yield* git(args, { cwd: root }))
  const leftOut = [...from.leftOut, ...to.leftOut]
  return fields.flatMap((path, index) =>
    index % 2 === 0 || touches(path, leftOut)
      ? []
      : [{ path, kind: KINDS[fields[index - 1] ?? ''] ?? ('update' as const) }],
  )
})

/** What going back to before a message would do to the files. */
export const previewRestore = Effect.fn('previewRestore')(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const { root, ...then } = yield* find(cwd, thread, message)
  return yield* changesBetween(root, yield* snapshot(root), then)
})

/**
 * Puts the files back as they were before a message: also those that somebody else changed since. The branch, its
 * commits and what is staged stay. How the files are now is kept as `undo`, to go back to. `announce` is told before
 * anything changes, so that it can be undone however it ends.
 */
export const restoreCheckpoint = Effect.fn('restoreCheckpoint')(function* (
  cwd: string,
  thread: ThreadId,
  message: ItemId,
  undo: ItemId,
  announce: (changes: ReadonlyArray<PathChange>) => Effect.Effect<void>,
) {
  const { root, ...then } = yield* find(cwd, thread, message)
  const now = yield* snapshot(root)
  yield* git([...QUIET, 'update-ref', refOf(thread, undo), now.commit], { cwd: root })
  const changes = yield* changesBetween(root, now, then)
  yield* announce(changes)
  yield* Effect.gen(function* () {
    const env = yield* ownIndex(root)
    yield* git([...QUIET, 'read-tree', then.commit], { cwd: root, env })
    // First, as a folder may have to make way for a file.
    for (const { kind, path } of changes)
      if (kind === 'delete') yield* Effect.promise(() => rm(join(root, path), { force: true }))
    const input = changes.flatMap(({ kind, path }) => (kind === 'delete' ? [] : [`${path}\0`])).join('')
    yield* git([...QUIET, 'checkout-index', '-f', '-z', '--stdin'], { cwd: root, env, input })
  }).pipe(Effect.scoped)
}, Effect.uninterruptible)

/** Lets git clean up everything that was kept for a thread. */
export const forgetCheckpoints = Effect.fn('forgetCheckpoints')(function* (cwd: string, thread: ThreadId) {
  const root = yield* findRoot(cwd)
  if (root === null) return
  const refs = yield* git(['for-each-ref', '--format=delete %(refname)', `${refsOf(thread)}/`], { cwd: root })
  if (refs !== '') yield* git([...QUIET, 'update-ref', '--stdin'], { cwd: root, input: refs })
})
