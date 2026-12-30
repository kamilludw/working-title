import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { changedUnseen, isReplaced } from './checkpoints.ts'
import { commitAt, git, tryGit } from './git.ts'
import { standingAt } from './standing.ts'

/** What there is before the first commit. */
export const emptyTree = (root: string) =>
  Effect.map(git(['hash-object', '-t', 'tree', '--stdin'], { cwd: root, input: '' }), (id) => id.trim())
const treeHere = Effect.fnUntraced(function* (root: string) {
  return (yield* commitAt(root, 'HEAD')) ?? (yield* emptyTree(root))
})
/** The names of all files in the last commit, and of all that are staged. */
const listCommitted = Effect.fnUntraced(function* (root: string) {
  return yield* git(['ls-tree', '-rz', '--name-only', '--full-tree', yield* treeHere(root)], { cwd: root })
})
const listStaged = (root: string) => git(['ls-files', '-z'], { cwd: root })

/** What git is going to write. Without an `id` it doesn't stay. */
interface Written {
  readonly path: string
  readonly id: string | null
}
const RAW = ['--raw', '--no-abbrev', '--no-renames', '-z']
/** A submodule only gets a folder, and one that goes leaves it. */
const SUBMODULE = /^:(\d+ )?160000 /
const readRaw = (said: string): ReadonlyArray<Written> => {
  const fields = said.split('\0')
  return fields.flatMap((path, index) => {
    const about = fields[index - 1] ?? ''
    return index % 2 === 0 || SUBMODULE.test(about) ? [] : [{ path, id: about.split(' ')[3] ?? null }]
  })
}

/** Names that are the same file on a disk that ignores capitals. */
const fold = (path: string) => path.normalize('NFC').toLowerCase()

/** Which of these files have the same in them as what is written there. */
const sameAs = Effect.fnUntraced(function* (root: string, files: ReadonlyArray<Written>) {
  // Git reads a name for each line, and one that starts with a quote as an escaped one.
  const plain = files.filter(({ id, path }) => id !== null && !/^"|\n/.test(path))
  if (plain.length === 0) return new Set<string>()
  const input = plain.map(({ path }) => `${path}\n`).join('')
  const { code, stdout } = yield* tryGit(['hash-object', '--stdin-paths'], { cwd: root, input })
  const ids = code === 0 ? stdout.split('\n') : []
  return new Set(plain.flatMap(({ id, path }, index) => (ids[index] === id ? [path] : [])))
})

interface Lost {
  readonly paths: ReadonlyArray<string>
  /** Those of them that git ignores. */
  readonly ignored: ReadonlyArray<string>
  /** All that is there and isn't in the last commit, also what git would refuse to replace. */
  readonly all: ReadonlyArray<string>
}
export const NOTHING: Lost = { paths: [], ignored: [], all: [] }
/**
 * Which of the user's own files git would replace with `written`, without a word: those that it ignores, and staged ones
 * whose name is a folder there, or the other way round. Any others it refuses by itself, and names them all.
 */
const findLost = Effect.fnUntraced(function* (
  root: string,
  written: ReadonlyArray<Written>,
  listKnown: typeof listStaged = listCommitted,
) {
  if (written.length === 0) return NOTHING
  const isThere = yield* Effect.promise(() =>
    Promise.all(written.map(async ({ path }) => !(await standingAt(root, path).next()).done)),
  )
  const taken = written.filter((_, index) => isThere[index])
  if (taken.length === 0) return NOTHING
  const known = new Set((yield* listKnown(root)).split('\0').map(fold))
  const own = yield* Effect.promise(() =>
    Promise.all(
      taken.map(async ({ id, path }) => {
        for await (const file of standingAt(root, path))
          if (!known.has(fold(file.path)))
            return [{ path: file.path, id: file.info.isFile() ? id : null, isReplaced: file.path !== path }]
        return []
      }),
    ),
  )
  const files = own.flat()
  if (files.length === 0) return NOTHING
  const input = files.map(({ path }) => `${path}\0`).join('')
  const said = yield* tryGit(['check-ignore', '-z', '--stdin'], { cwd: root, input })
  const isIgnored = new Set(said.stdout.split('\0'))
  const same = yield* sameAs(
    root,
    files.filter(({ isReplaced }) => !isReplaced),
  )
  // A reset refuses one that it doesn't ignore whatever is in it.
  const others = files.filter(({ path }) => !same.has(path) || !isIgnored.has(path))
  const all = [...new Set(others.map(({ path }) => path))]
  const replaced = new Set(others.flatMap(({ isReplaced, path }) => (isReplaced ? [path] : [])))
  const names = all.filter((path) => replaced.has(path) || isIgnored.has(path))
  return { paths: names, ignored: names.filter((path) => isIgnored.has(path)), all } satisfies Lost
})

/** What going from the last commit to `to` would replace, of all files or of those that git ignores. */
export const lostTo = Effect.fnUntraced(function* (root: string, to: string) {
  const here = yield* treeHere(root)
  const differing = (filter: 'A' | 'a') =>
    Effect.map(git(['diff-tree', '-r', `--diff-filter=${filter}`, ...RAW, here, to], { cwd: root }), readRaw)
  const known = yield* differing('a')
  // Git also deletes a folder in place of a file that goes, and a link in place of a folder with changes.
  const areReplaced = yield* Effect.promise(() => Promise.all(known.map(({ path }) => isReplaced(root, path))))
  return yield* findLost(root, [...(yield* differing('A')), ...known.filter((_, index) => areReplaced[index])])
})

const MAX_NAMED = 3
export const nameSome = (paths: ReadonlyArray<string>) => {
  const more = paths.length - MAX_NAMED
  return `${paths.slice(0, MAX_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}
export const refuse = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  if (paths.length === 0) return
  return yield* new Rejected({ message: `This would overwrite ${nameSome(paths)}. Move your own away first.` })
})
/** Refuses when git would replace files of the user's without a word on the way to `to`. */
export const refuseLoss = (root: string, to: string) => Effect.flatMap(lostTo(root, to), ({ paths }) => refuse(paths))

/** What comes out of a merge, conflicts too. Without an answer git won't do the merge either. */
const mergedTree = Effect.fnUntraced(function* (root: string, ours: string, theirs: string, base: string | null) {
  const from = base === null ? [] : [`--merge-base=${base}`]
  const { code, stdout } = yield* tryGit(['merge-tree', '--write-tree', '-z', ...from, ours, theirs], { cwd: root })
  return code > 1 ? null : (stdout.split('\0')[0] ?? '')
})

/** The same for a merge, or for a pick or revert, whose `base` is what it is a change from. */
export const refuseLossOfMerge = Effect.fnUntraced(function* (root: string, theirs: string, base: string | null) {
  const tree = yield* mergedTree(root, 'HEAD', theirs, base)
  if (tree === null) return
  yield* refuseLoss(root, tree)
  // Git refuses these as well, by their `stat`, but puts all files back as they were in the last commit.
  const unseen = yield* changedUnseen(root, undefined, 'stat')
  if (unseen.length === 0) return
  const names = ['diff-tree', '-r', '--name-only', '--no-renames', '-z', yield* treeHere(root), tree]
  const changing = new Set((yield* git(names, { cwd: root })).split('\0'))
  yield* refuse(unseen.filter((path) => changing.has(path)))
})

/** Git only finds out that it can't write the new files of a stash once it has changed the others. */
export const refuseTaken = Effect.fnUntraced(function* (root: string, stash: string) {
  const added = yield* commitAt(root, `${stash}^3`)
  if (added === null) return
  const listed = yield* git(['ls-tree', '-rz', '--name-only', '--full-tree', added], { cwd: root })
  // Git merges a stash with what is staged, and can't while there are conflicts.
  const { code, stdout } = yield* tryGit(['write-tree'], { cwd: root })
  if (code !== 0) return
  const staged = stdout.trim()
  const merged = yield* mergedTree(root, staged, stash, `${stash}^1`)
  if (merged === null) return
  const names = ['diff-tree', '-r', '--name-only', '--no-renames', '--diff-filter=D', '-z', staged, merged]
  // Those make way before.
  const going = new Set((yield* git(names, { cwd: root })).split('\0').map(fold))
  const taken = yield* Effect.promise(async () => {
    const found = new Set<string>()
    for (const path of listed.split('\0').filter(Boolean))
      for await (const file of standingAt(root, path)) if (!going.has(fold(file.path))) found.add(file.path)
    return [...found]
  })
  yield* refuse(taken)
})

/** Those marked `assume-unchanged`. Git leaves alone the ones marked `skip-worktree`. */
const ASSUMED = /^[a-z]/
/** What setting all files to those of `to` would replace. */
const lostToReset = Effect.fnUntraced(function* (root: string, to: string, listKnown?: typeof listStaged) {
  // The other way round, as git then says what it writes.
  const args = ['diff', '-R', '--diff-filter=A', '--ignore-submodules=all', ...RAW, to, '--']
  return yield* findLost(root, readRaw(yield* git(args, { cwd: root })), listKnown)
})
/** Of those that a stash would replace, it only leaves out what git ignores or takes for unchanged. */
export const lostToStash = Effect.fnUntraced(function* (root: string) {
  return [...(yield* lostToReset(root, 'HEAD')).ignored, ...(yield* changedUnseen(root, ASSUMED))]
})
export const refuseLossOfStash = (root: string) => Effect.flatMap(lostToStash(root), refuse)
/** Before what is staged is put in a stash for an abort: git refuses that because of a file that it doesn't know. */
export const refuseLossOfAbort = Effect.fnUntraced(function* (root: string, to: string, isRebase: boolean) {
  if (isRebase) yield* refuse(yield* changedUnseen(root, ASSUMED))
  const { all, ignored } = yield* lostToReset(root, to, listStaged)
  if (all.length === 0) return
  const committed = new Set((yield* listCommitted(root)).split('\0').map(fold))
  // What was only taken out of git goes to the stash as well, but no secret should.
  yield* refuse(all.filter((path) => ignored.includes(path) || !committed.has(fold(path))))
})

/**
 * The same for repeating these commits: each writes what it had, if only for a while. By then git may go by the
 * `.gitignore` of another commit, so it doesn't matter which files are ignored now.
 */
export const refuseLossOfRepeat = Effect.fnUntraced(function* (root: string, commits: ReadonlyArray<string>) {
  const args = ['log', '--no-merges', '--format=', '--diff-filter=d', ...RAW, ...commits, '--']
  const passing = readRaw(yield* git(args, { cwd: root })).map(({ path }) => ({ path, id: null }))
  // Nothing else is staged before an update, and Continue commits what is.
  yield* refuse((yield* findLost(root, passing, listStaged)).all)
})
