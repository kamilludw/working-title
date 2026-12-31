import { access, constants, realpath, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Effect, Schema, Semaphore } from 'effect'
import type { ItemId, PathChange, ThreadId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { gitDirOf, sharedGitDir } from '../worktrees/head.ts'
import { git, NO_HOOKS, tryGit } from './git.ts'
import { copyIndex, makeIndexFolder, removeIndexFolder } from './keptIndex.ts'
import { look, standingAt } from './standing.ts'
import { turnOf } from './turns.ts'

const refsOf = (thread: ThreadId) => `refs/hearthside/${thread}`
/** Item ids come from agents too, so they may hold anything. */
export const refOf = (thread: ThreadId, message: ItemId) => `${refsOf(thread)}/${Buffer.from(message).toString('hex')}`

/** Bigger files that git doesn't know yet, such as a database dump, would make every message slow. */
const MAX_NEW_FILE = 10 * 1024 * 1024
/** All that git doesn't know yet, together: each copy puts them into the repo. */
const MAX_NEW_FILES = 100 * 1024 * 1024
const WHO = Object.fromEntries(
  ['AUTHOR', 'COMMITTER'].flatMap((role) => [
    [`GIT_${role}_NAME`, 'Hearthside'],
    [`GIT_${role}_EMAIL`, 'hearthside@localhost'],
  ]),
)
/** The user's hooks are for the user's commits. */
export const QUIET = [...NO_HOOKS, '-c', 'core.fsmonitor=false']
export const paths = (output: string) => output.split('\0').filter((path) => path !== '')
const asInput = (paths: ReadonlyArray<string>) => paths.map((path) => `${path}\0`).join('')

/** The message of a checkpoint's commit: all worktrees of a repo see each other's. */
const About = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    leftOut: Schema.Array(Schema.String),
    /** What git ignored, a whole folder with a slash at its end. Missing in older ones. */
    ignored: Schema.optionalKey(Schema.Array(Schema.String)),
    /** When it was made. Missing in older ones. */
    at: Schema.optionalKey(Schema.Number),
    /** The only files that going back to it is about. Missing for all. */
    only: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
)
export const readAbout = Schema.decodeUnknownEffect(About)

/** The repo around a folder: its top folder, the user's index and the newest commit. */
interface Place {
  readonly root: string
  readonly index: string
  readonly head: string
}
/** Null without a repo or before its first commit. All in one call, as this is done at every message. */
export const placeOf = Effect.fnUntraced(function* (cwd: string) {
  const args = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-path', 'index', 'HEAD']
  const { code, stdout } = yield* tryGit(args, { cwd })
  const [root = '', index = '', head = ''] = stdout.split('\n')
  return code === 0 ? ({ root, index, head } satisfies Place) : null
})
/** The top folder of that repo. */
export const findRoot = (cwd: string) => Effect.map(placeOf(cwd), (place) => place?.root ?? null)

/** Where the user's index is. */
export const findIndex = (root: string) =>
  Effect.map(git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: root }), (path) => path.trim())

/** An index of our own, so that what the user has staged stays as it is. `theirs` is the user's, if known. */
export const ownIndex = (root: string, theirs?: string) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(Effect.promise(makeIndexFolder), (dir) =>
      Effect.promise(() => removeIndexFolder(dir)),
    )
    const index = join(dir, 'index')
    const from = theirs ?? (yield* findIndex(root))
    // A copy knows which files are unchanged, so that git needn't read them all.
    yield* Effect.promise(() => copyIndex(from, index))
    return { GIT_INDEX_FILE: index, ...WHO }
  })

/** Whether a folder is there now, or a link instead of a folder above it. Git gives up on all paths for one of those. */
export const isReplaced = async (root: string, path: string) => {
  if ((await look(join(root, path)))?.isDirectory()) return true
  for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1))
    if ((await look(join(root, path.slice(0, end))))?.isSymbolicLink()) return true
  return false
}

/** For `git add`: there can be more paths than fit on a command line. */
const FROM_INPUT = ['--pathspec-from-file=-', '--pathspec-file-nul']
/** Only another repo is listed as a folder. */
const isRepo = (path: string) => path.endsWith('/')

/** Whether `path` is one of these, or in a folder of them. */
const isAmong = (path: string, listed: ReadonlyArray<string>) =>
  listed.some((other) => (other.endsWith('/') ? path.startsWith(other) : path === other))

/**
 * Without the folders that aren't meant as a whole, in what `git ls-files --directory` lists. One that only has such files,
 * but isn't one itself, comes just before what is in it.
 */
export const onlyWhole = (listed: ReadonlyArray<string>) =>
  listed.filter((path, index) => !(path.endsWith('/') && listed[index + 1]?.startsWith(path)))

/** What git ignores: whole folders, or files by themselves. */
export const listIgnored = Effect.fnUntraced(function* (root: string, env: Record<string, string>) {
  const args = ['ls-files', '-oiz', '--exclude-standard', '--directory']
  return onlyWhole(paths(yield* git(args, { cwd: root, env })))
})

/** How much there is to keep of a new file. Null when it is too big, or can't be read: git would give up on all files. */
const sizeToKeep = async (path: string) => {
  const info = await look(path)
  // Of a link git keeps where it goes, whatever is there.
  if (!info?.isFile()) return 0
  if (info.size > MAX_NEW_FILE) return null
  return access(path, constants.R_OK).then(
    () => info.size,
    () => null,
  )
}
const isKeepable = async (path: string) => (await sizeToKeep(path)) !== null

/** The largest of these files, as many as have to go for the rest to stay within the limit. */
const largestOver = (files: ReadonlyArray<{ readonly path: string; readonly size: number }>) => {
  let total = files.reduce((sum, { size }) => sum + size, 0)
  const over: Array<string> = []
  for (const { path, size } of files.toSorted((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1))) {
    if (total <= MAX_NEW_FILES) break
    over.push(path)
    total -= size
  }
  return over
}

/** Those of the files of `then` that are still there, but that git ignores by now. */
const ignoredSince = Effect.fnUntraced(function* (
  root: string,
  then: ReadonlyArray<string>,
  ignored: ReadonlyArray<string>,
) {
  const hidden = then.filter((path) => isAmong(path, ignored))
  const isThere = async (path: string) =>
    (await look(join(root, path))) !== null && !(await isReplaced(root, path)) && isKeepable(join(root, path))
  const there = yield* Effect.promise(() => Promise.all(hidden.map(isThere)))
  return hidden.filter((_, index) => there[index])
})

/**
 * Commits everything in the folder, except what git ignores and repos inside, without the user's branch or index noticing.
 * For undo it notes what git ignores, and takes what is in `since` of that, and of the new files whatever they add up
 * to: undo only puts back what it has a copy of. The index in `env` stays until the scope closes.
 */
const commitAll = Effect.fnUntraced(function* (
  { head, index, root }: Place,
  undo: { readonly since: string | null } | null,
) {
  const env = yield* ownIndex(root, index)
  // Each goes through all folders.
  const [others, ignored] = yield* Effect.all(
    [
      git(['ls-files', '-oz', '--exclude-standard'], { cwd: root, env }),
      undo ? listIgnored(root, env) : Effect.succeed([]),
    ],
    { concurrency: 2 },
  )
  const untracked = paths(others)
  const sizes = yield* Effect.promise(() => Promise.all(untracked.map((path) => sizeToKeep(join(root, path)))))
  const then = undo?.since
    ? paths(yield* git(['ls-tree', '-rz', '--name-only', '--full-tree', undo.since], { cwd: root }))
    : []
  const wasKept = new Set(then)
  const over = largestOver(
    untracked.flatMap((path, index) => (wasKept.has(path) ? [] : [{ path, size: sizes[index] ?? 0 }])),
  )
  const isOver = new Set(over)
  const leftOut = untracked.filter((path, index) => isRepo(path) || sizes[index] === null || isOver.has(path))
  const hidden = yield* ignoredSince(root, then, ignored)
  yield* git([...QUIET, 'add', '-u', '--sparse'], { cwd: root, env, timeout: 20_000 })
  const isLeftOut = new Set(leftOut)
  const added = [...untracked.filter((path) => !isLeftOut.has(path)), ...hidden]
  if (added.length > 0) {
    // Not by `add`, which would look for each path left out in all files. `--remove`: one that is gone by now is no error.
    const args = ['update-index', '--add', '--remove', '--replace', '-z', '--stdin']
    yield* git([...QUIET, ...args], { cwd: root, env, input: asInput(added), timeout: 20_000 })
  }
  const tree = (yield* git(['write-tree'], { cwd: root, env })).trim()
  const input = JSON.stringify({ root, leftOut, ignored, at: Date.now() } satisfies typeof About.Type)
  const commit = (yield* git([...QUIET, 'commit-tree', tree, '-p', head, '-F', '-'], { cwd: root, env, input })).trim()
  return { commit, env, leftOut, over }
})
export const snapshot = (place: Place, since: string | null = null) =>
  commitAll(place, { since }).pipe(
    Effect.map(({ commit, leftOut, over }) => ({ commit, leftOut, over })),
    Effect.scoped,
  )

/**
 * Remembers how the files were before a message. Does nothing outside git. Returns the new files that it left out only
 * because all of them together are too big.
 */
export const saveCheckpoint = Effect.fn('saveCheckpoint')(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const place = yield* placeOf(cwd)
  if (place === null) return []
  const { commit, over } = yield* snapshot(place)
  yield* keepFor(place.root, thread, message, commit)
  return over
})

const messageOf = (root: string, commit: string) =>
  Effect.map(git(['log', '-1', '--no-show-signature', '--format=%B', commit], { cwd: root }), (text) => text.trimEnd())

/** Remembers a snapshot as what was before an item. With `only`, going back is about these files, and leaves the rest. */
export const keepFor = Effect.fnUntraced(function* (
  root: string,
  thread: ThreadId,
  item: ItemId,
  commit: string,
  only: ReadonlyArray<string> | null = null,
) {
  const noted = Effect.fnUntraced(function* (only: ReadonlyArray<string>) {
    const about = yield* Effect.orDie(readAbout(yield* messageOf(root, commit)))
    const args = ['commit-tree', `${commit}^{tree}`, '-p', `${commit}^`, '-F', '-']
    const input = JSON.stringify({ ...about, only } satisfies typeof About.Type)
    return (yield* git([...QUIET, ...args], { cwd: root, env: WHO, input })).trim()
  })
  const kept = only === null ? commit : yield* noted(only)
  yield* git([...QUIET, 'update-ref', refOf(thread, item), kept], { cwd: root })
})

const isWorktree = (root: string) => Effect.promise(async () => (await sharedGitDir(await gitDirOf(root))) !== null)

/** What was kept before a message. Null when nothing was, or in another folder. */
export const findCheckpoint = Effect.fnUntraced(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const root = yield* findRoot(cwd)
  const { code, stdout } = root
    ? yield* tryGit(['rev-parse', '--verify', '--quiet', refOf(thread, message)], { cwd: root })
    : { code: 1, stdout: '' }
  if (root === null || code !== 0) return null
  const commit = stdout.trim()
  const kept = { root, message, commit }
  const text = yield* messageOf(root, commit)
  // Older ones only have the paths of what was left out. In a worktree they can be of the folder the chat came from.
  const about = yield* Effect.orElseSucceed(readAbout(text), () => null)
  if (about === null)
    return (yield* isWorktree(root)) ? null : { ...kept, leftOut: paths(text), ignored: [], at: null, only: null }
  const { at = null, ignored = [], leftOut, only = null } = about
  return about.root === root ? { ...kept, leftOut, ignored, at, only } : null
})
/** What was kept before the first of these messages that has something in this folder. */
export const findFirst = Effect.fnUntraced(function* (root: string, thread: ThreadId, messages: ReadonlyArray<ItemId>) {
  for (const message of messages) {
    const found = yield* findCheckpoint(root, thread, message)
    if (found) return found
  }
  return null
})
/** What was kept before the newest of the `older` messages at which the files were others than at `kept`. */
export const findEarlier = Effect.fnUntraced(function* (
  root: string,
  thread: ThreadId,
  kept: Checkpoint,
  older: ReadonlyArray<ItemId>,
) {
  const format = '--format=%(refname) %(tree)'
  const refs = (yield* git(['for-each-ref', format, `${refsOf(thread)}/`], { cwd: root })).split('\n')
  const trees = new Map(refs.map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]))
  const now = (yield* git(['rev-parse', `${kept.commit}^{tree}`], { cwd: root })).trim()
  for (const message of older) {
    const tree = trees.get(refOf(thread, message))
    if (tree === undefined || tree === now) continue
    const found = yield* findCheckpoint(root, thread, message)
    if (found) return found
  }
  return null
})
export type Checkpoint = NonNullable<Effect.Success<ReturnType<typeof findCheckpoint>>>
const find = Effect.fnUntraced(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const found = yield* findCheckpoint(cwd, thread, message)
  if (found) return found
  if ((yield* findRoot(cwd)) !== null)
    return yield* new Rejected({ message: 'The files of that moment were not kept, or are of another folder.' })
  yield* git(['rev-parse', '--show-toplevel'], { cwd }).pipe(
    Effect.mapError((error) =>
      /not a git repository/i.test(error.message)
        ? new Rejected({ message: 'Undo needs git, and this folder isn’t in a repo.' })
        : error,
    ),
  )
  return yield* new Rejected({ message: 'Undo works from the repo’s first commit on.' })
})

/**
 * An index in which `git diff` finds what changed since a checkpoint. The user's doesn't do: a file that git didn't know
 * at the time would look new, and one that is new now would be missing. `theirs` is the user's or a copy, if known.
 */
export const indexSince = Effect.fnUntraced(function* (
  { commit, leftOut, root }: Pick<Checkpoint, 'commit' | 'leftOut' | 'root'>,
  theirs?: string,
) {
  const env = yield* ownIndex(root, theirs)
  yield* git([...QUIET, 'read-tree', '--reset', commit], { cwd: root, env })
  const untracked = paths(yield* git(['ls-files', '-oz', '--exclude-standard'], { cwd: root, env }))
  const repos = [...leftOut, ...untracked].filter(isRepo).map((path) => `:(top,exclude,literal)${path}`)
  // Only the names of new files, or git would store what is in them each time.
  const args = ['add', '--intent-to-add', '--ignore-removal', '--ignore-errors', '--sparse', ...FROM_INPUT]
  // Whatever it says: an agent at work may delete a file while git looks at it.
  yield* tryGit([...QUIET, ...args], { cwd: root, env, input: asInput([':/', ...repos]) })
  // Afterwards, as git would look for each of them in all files.
  const files = leftOut.filter((path) => !isRepo(path))
  if (files.length > 0)
    yield* git([...QUIET, 'update-index', '--force-remove', '-z', '--stdin'], { cwd: root, env, input: asInput(files) })
  return env
})

/** The user's index, but it also has the names of these new files, so that `git diff` sees which of them was moved. */
export const indexWith = Effect.fnUntraced(function* (root: string, untracked: ReadonlyArray<string>, theirs?: string) {
  const env = yield* ownIndex(root, theirs)
  const keepable = yield* Effect.promise(() => Promise.all(untracked.map((path) => isKeepable(join(root, path)))))
  const args = ['add', '--intent-to-add', '--sparse', ...FROM_INPUT]
  const input = asInput(untracked.filter((_, index) => keepable[index]))
  // Whatever it says, as above.
  yield* tryGit([...QUIET, ...args], { cwd: root, env: { ...env, GIT_LITERAL_PATHSPECS: '1' }, input })
  return env
})

/** Whether there is nothing that git neither ignores nor has in this index. */
const knowsAll = (root: string, env: Record<string, string>) =>
  Effect.map(git(['ls-files', '-oz', '--exclude-standard'], { cwd: root, env }), (others) => others === '')

/** The files that git is told not to look at: `skip-worktree` shows as S, `assume-unchanged` as a small letter. */
const OVERLOOKED = /^[Sa-z]/
const listOverlooked = (root: string, marked = OVERLOOKED) =>
  Effect.map(git(['ls-files', '-vz'], { cwd: root }), (files) =>
    paths(files).flatMap((file) => (marked.test(file) ? [file.slice(2)] : [])),
  )
const overlooks = (root: string) => Effect.map(listOverlooked(root), ({ length }) => length > 0)

/** Which files have changes that git is told not to look at. By `stat` also those that were written again as they were. */
export const changedUnseen = Effect.fnUntraced(function* (
  root: string,
  marked = OVERLOOKED,
  by: 'content' | 'stat' = 'content',
) {
  const overlooked = yield* listOverlooked(root, marked)
  // Those outside of a sparse checkout aren't there.
  const isThere = yield* Effect.promise(() => Promise.all(overlooked.map((path) => look(join(root, path)))))
  const there = overlooked.filter((_, index) => isThere[index] !== null)
  if (there.length === 0) return []
  const env = yield* ownIndex(root)
  const input = asInput(there)
  for (const flag of ['--no-skip-worktree', '--no-assume-unchanged'])
    yield* git([...QUIET, 'update-index', flag, '-z', '--stdin'], { cwd: root, env, input })
  // It fails when any did change.
  if (by === 'content') yield* tryGit([...QUIET, 'update-index', '-q', '--refresh'], { cwd: root, env })
  const changed = new Set(paths(yield* git([...QUIET, 'diff-files', '--name-only', '-z'], { cwd: root, env })))
  return there.filter((path) => changed.has(path))
}, Effect.scoped)

/**
 * The files as they are now, but for what git ignores. Null when git can't tell all of them. `isUntouched`: whether none
 * was written since, not even as it was. It needs the scope to be open.
 */
export const seeFiles = Effect.fnUntraced(function* (cwd: string) {
  const place = yield* placeOf(cwd)
  if (place === null || (yield* overlooks(place.root))) return null
  const { root } = place
  const began = Date.now()
  const { commit, env, leftOut } = yield* commitAll(place, null)
  if (leftOut.length > 0) return null
  const isUntouched = Effect.gen(function* () {
    if (!(yield* knowsAll(root, env))) return false
    const files = paths(yield* git(['ls-files', '-z'], { cwd: root, env }))
    // By when they last changed in any way, which nothing can set back.
    const infos = yield* Effect.promise(() => Promise.all(files.map((path) => look(join(root, path)))))
    return infos.every((info) => info !== null && info.ctimeMs < began)
  })
  return { root, commit, isUntouched }
})
export type SeenFiles = NonNullable<Effect.Success<ReturnType<typeof seeFiles>>>

/** Whether the files are what they were then. */
export const isStill = Effect.fnUntraced(function* ({ commit, root }: Pick<SeenFiles, 'commit' | 'root'>) {
  if (yield* overlooks(root)) return false
  const env = yield* indexSince({ commit, root, leftOut: [] })
  const args = ['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', commit, '--']
  return (yield* tryGit([...QUIET, ...args], { cwd: root, env })).code === 0 && (yield* knowsAll(root, env))
}, Effect.scoped)

/** Of what `git diff --raw` says about a path. */
const SUBMODULE = /^:(\d+ )?160000 /
const KINDS: Readonly<Record<string, PathChange['kind']>> = { A: 'add', D: 'delete' }
export const changesBetween = Effect.fnUntraced(function* (root: string, from: string, to: string) {
  const fields = paths(yield* git(['diff', '--no-renames', '--raw', '-z', from, to], { cwd: root }))
  return fields.flatMap((path, index) => {
    const about = fields[index - 1] ?? ''
    // A repo of its own, whose files are not in here.
    if (index % 2 === 0 || SUBMODULE.test(about)) return []
    return [{ path, kind: KINDS[about.slice(-1)] ?? ('update' as const) }]
  })
})

/** Whether writing `path` would replace a file that is not in `known`, by their `ino`. */
const isTaken = async (root: string, path: string, known: ReadonlySet<number>) => {
  for await (const { info } of standingAt(root, path)) if (!known.has(info.ino)) return true
  return false
}

/** Which of the new files among `changes` have something in their way that no snapshot has. */
export const findTaken = (root: string, changes: ReadonlyArray<PathChange>) =>
  Effect.promise(async () => {
    const going = changes.filter(({ kind }) => kind === 'delete')
    const known = new Set(
      (await Promise.all(going.map(({ path }) => look(join(root, path))))).map((it) => it?.ino ?? 0),
    )
    const added = changes.flatMap(({ kind, path }) => (kind === 'add' ? [path] : []))
    const taken = await Promise.all(added.map((path) => isTaken(root, path, known)))
    return added.filter((_, index) => taken[index])
  })

/** Tells whether a path was there at a checkpoint without being kept. */
const wasThereIn = ({ ignored, leftOut }: Checkpoint) => {
  // Where a disk doesn't tell `d` from `D`, git may have another name for the same folder by now.
  const there = [...leftOut, ...ignored].map((path) => path.toLowerCase())
  return (path: string) => isAmong(path.toLowerCase(), there)
}

/**
 * What to do to get from the snapshot `now` to `commit`. Files that one of them left out stay as they are: nobody
 * could bring them back. So do those that git ignored then, or a change of .gitignore would delete them.
 */
const planRestore = Effect.fnUntraced(function* (then: Checkpoint, now: string) {
  const { commit, only, root } = then
  const wasThere = wasThereIn(then)
  const changes = (yield* changesBetween(root, now, commit)).filter(
    ({ kind, path }) => (only === null || only.includes(path)) && (kind !== 'delete' || !wasThere(path)),
  )
  const taken = new Set(yield* findTaken(root, changes))
  return changes.filter(({ path }) => !taken.has(path))
})

/** The files as they are now, with those of the checkpoint that git ignores by now. */
const snapshotFor = Effect.fnUntraced(function* ({ commit, root }: Checkpoint) {
  const place = yield* placeOf(root)
  if (place === null) return yield* new Rejected({ message: 'This folder is not in a git repository.' })
  return yield* snapshot(place, commit)
})

/**
 * What going back to before a message would do to the files. `stays`: what is new since and stays, as there is no copy of
 * it.
 */
export const previewRestore = Effect.fn('previewRestore')(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const then = yield* find(cwd, thread, message)
  const { commit, leftOut } = yield* snapshotFor(then)
  const wasThere = wasThereIn(then)
  const stays = then.only === null ? leftOut.filter((path) => !wasThere(path)) : []
  return { changes: yield* planRestore(then, commit), stays }
})

/** The files from before a message that are gone: not moved, and no other has the name. None when nothing was kept. */
export const goneSince = Effect.fn('goneSince')(function* (cwd: string, thread: ThreadId, message: ItemId) {
  const then = yield* findCheckpoint(cwd, thread, message)
  if (then === null) return []
  const { commit, root } = then
  const { commit: now } = yield* snapshotFor(then)
  const args = ['diff', '-M', '--diff-filter=D', '--name-only', '--no-ext-diff', '--ignore-submodules=all', '-z']
  const deleted = paths(yield* git([...args, commit, now], { cwd: root }))
  if (deleted.length === 0) return []
  const left = paths(yield* git(['ls-tree', '-rz', '--name-only', '--full-tree', now], { cwd: root }))
  const names = new Set(left.map((path) => basename(path)))
  // Git may ignore one by now, or may not have been able to read it.
  const there = yield* Effect.promise(() => Promise.all(deleted.map((path) => look(join(root, path)))))
  return deleted.filter((path, index) => there[index] === null && !names.has(basename(path)))
})

/** Refuses to put back other files than the user saw. */
export const refuseOthers = (changes: ReadonlyArray<PathChange>, shown: ReadonlyArray<PathChange>) => {
  const namesOf = (all: ReadonlyArray<PathChange>) => all.map(({ kind, path }) => `${kind} ${path}`).join('\0')
  return namesOf(changes) === namesOf(shown)
    ? Effect.void
    : Effect.fail(new Rejected({ message: 'The files changed meanwhile. Look again.' }))
}

/** Deletes the folders that these deleted files leave empty, if they were made after `at`. Never `cwd`: a chat is there. */
export const removeEmptied = async (root: string, cwd: string, deleted: ReadonlyArray<string>, at: number) => {
  const own = `${await realpath(cwd).catch(() => cwd)}/`
  for (const path of deleted)
    for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) {
      const full = join(root, folder)
      const isNew = ((await look(full))?.birthtimeMs ?? 0) > at
      if (!isNew || own.startsWith(`${full}/`)) break
      const isGone = await rmdir(full).then(
        () => true,
        () => false,
      )
      if (!isGone) break
    }
}

/** Makes these changes in the folder, to the files of a commit or tree. What is staged stays. */
export const writeFiles = Effect.fnUntraced(function* (root: string, to: string, changes: ReadonlyArray<PathChange>) {
  const env = yield* ownIndex(root)
  yield* git([...QUIET, 'read-tree', to], { cwd: root, env })
  // Deleted first, as a folder may have to make way for a file.
  for (const { kind, path } of changes)
    if (kind === 'delete')
      yield* Effect.tryPromise({
        try: () => rm(join(root, path), { force: true }),
        catch: () => new Rejected({ message: `${path} could not be deleted.` }),
      })
  const input = asInput(changes.flatMap(({ kind, path }) => (kind === 'delete' ? [] : [path])))
  // A sparse checkout would skip what is outside of it without a word.
  const args = ['checkout-index', '-f', '--ignore-skip-worktree-bits', '-z', '--stdin']
  yield* git([...QUIET, ...args], { cwd: root, env, input })
}, Effect.scoped)

/**
 * Puts the files back as they were before a message: also those that somebody else changed since, if they are among
 * `shown`. The branch, its commits and what is staged stay. How the files are now is kept as `undo`, to go back to.
 */
export const restoreCheckpoint = Effect.fn('restoreCheckpoint')(function* <E = never, R = never>(
  cwd: string,
  thread: ThreadId,
  message: ItemId,
  undo: ItemId,
  shown: ReadonlyArray<PathChange>,
  /** Also runs when it failed halfway, as that can be undone too. */
  onChanged: (changes: ReadonlyArray<PathChange>) => Effect.Effect<void, E, R> = () => Effect.void,
) {
  const then = yield* find(cwd, thread, message)
  const { at, commit, only, root } = then
  return yield* Effect.gen(function* () {
    const { commit: now } = yield* snapshotFor(then)
    const changes = yield* planRestore(then, now)
    yield* refuseOthers(changes, shown)
    yield* keepFor(root, thread, undo, now, only)
    const exit = yield* Effect.exit(writeFiles(root, commit, changes))
    const going = changes.flatMap(({ kind, path }) => (kind === 'delete' ? [path] : []))
    if (at !== null) yield* Effect.promise(() => removeEmptied(root, cwd, going, at))
    yield* onChanged(changes)
    yield* exit
    return changes
  }).pipe(Effect.scoped, Semaphore.withPermit(turnOf(root)))
}, Effect.uninterruptible)

/** For a copy of a thread that has only these items. */
export const copyCheckpoints = Effect.fn('copyCheckpoints')(function* (
  cwd: string,
  from: ThreadId,
  to: ThreadId,
  items: ReadonlyArray<ItemId>,
) {
  const root = yield* findRoot(cwd)
  if (root === null) return
  const format = '--format=%(refname) %(objectname)'
  const refs = (yield* git(['for-each-ref', format, `${refsOf(from)}/`], { cwd: root })).split('\n')
  const kept = new Map(refs.map((line) => line.split(' ') as [string, string]))
  const input = items.flatMap((item) => {
    const commit = kept.get(refOf(from, item))
    return commit ? [`create ${refOf(to, item)} ${commit}\n`] : []
  })
  if (input.length > 0) yield* git([...QUIET, 'update-ref', '--stdin'], { cwd: root, input: input.join('') })
})

/** Lets git clean up everything that was kept for these threads. Fails when the folder can't be read, or is away. */
export const forgetCheckpoints = Effect.fn('forgetCheckpoints')(function* (
  cwd: string,
  threads: ReadonlyArray<ThreadId>,
) {
  const { code, stderr, stdout } = yield* tryGit(['for-each-ref', '--format=%(refname)', 'refs/hearthside/'], { cwd })
  if (code !== 0 && /not a git repository/i.test(stderr)) return
  if (code !== 0) return yield* new Rejected({ message: stderr.trim() })
  const gone = new Set(threads.map(refsOf))
  const refs = stdout.split('\n').filter((ref) => gone.has(ref.slice(0, ref.lastIndexOf('/'))))
  const input = refs.map((ref) => `delete ${ref}\n`).join('')
  if (input !== '') yield* git([...QUIET, 'update-ref', '--stdin'], { cwd, input })
})
