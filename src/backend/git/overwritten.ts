import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { commitAt, git, tryGit } from './git.ts'

export const look = (path: string) => lstat(path).catch(() => null)

interface Standing {
  readonly path: string
  readonly info: Stats
}
async function* filesIn(root: string, path: string): AsyncGenerator<Standing> {
  const info = await look(join(root, path))
  if (!info?.isDirectory()) return info === null ? undefined : yield { path, info }
  for (const name of await readdir(join(root, path))) yield* filesIn(root, `${path}/${name}`)
}
/** The files that writing one at `path` would replace: there, in a folder there, or in place of a folder above it. */
export async function* standingAt(root: string, path: string): AsyncGenerator<Standing> {
  // From the top, as a link to another folder would show what is there.
  for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
    const above = path.slice(0, end)
    const info = await look(join(root, above))
    if (info === null) return
    if (!info.isDirectory()) return yield { path: above, info }
  }
  yield* filesIn(root, path)
}

/** What there is before the first commit. */
export const emptyTree = (root: string) =>
  Effect.map(git(['hash-object', '-t', 'tree', '--stdin'], { cwd: root, input: '' }), (id) => id.trim())
const treeHere = Effect.fnUntraced(function* (root: string) {
  return (yield* commitAt(root, 'HEAD')) ?? (yield* emptyTree(root))
})

/** What git is going to write. Without an `id` it doesn't stay. */
interface Written {
  readonly path: string
  readonly id: string | null
}
const RAW = ['--raw', '--no-abbrev', '--no-renames', '-z']
/** A submodule only gets a folder. */
const SUBMODULE = /^:\d+ 160000 /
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
const findLost = Effect.fnUntraced(function* (root: string, written: ReadonlyArray<Written>) {
  if (written.length === 0) return NOTHING
  const isThere = yield* Effect.promise(() =>
    Promise.all(written.map(async ({ path }) => !(await standingAt(root, path).next()).done)),
  )
  const taken = written.filter((_, index) => isThere[index])
  if (taken.length === 0) return NOTHING
  const listing = ['ls-tree', '-rz', '--name-only', '--full-tree', yield* treeHere(root)]
  const tracked = yield* git(listing, { cwd: root })
  const known = new Set(tracked.split('\0').map(fold))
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
  const others = files.filter(({ path }) => !same.has(path))
  const all = [...new Set(others.map(({ path }) => path))]
  const replaced = new Set(others.flatMap(({ isReplaced, path }) => (isReplaced ? [path] : [])))
  const names = all.filter((path) => replaced.has(path) || isIgnored.has(path))
  return { paths: names, ignored: names.filter((path) => isIgnored.has(path)), all } satisfies Lost
})

/** What going from the last commit to `to` would replace, of all files or of those that git ignores. */
export const lostTo = Effect.fnUntraced(function* (root: string, to: string) {
  const args = ['diff-tree', '-r', '--diff-filter=A', ...RAW, yield* treeHere(root), to]
  const said = yield* git(args, { cwd: root })
  return yield* findLost(root, readRaw(said))
})

const MAX_NAMED = 3
const refuse = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  if (paths.length === 0) return
  const more = paths.length - MAX_NAMED
  const names = `${paths.slice(0, MAX_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  return yield* new Rejected({ message: `This would overwrite ${names}. Move your own away first.` })
})
/** Refuses when git would replace files of the user's without a word on the way to `to`. */
export const refuseLoss = (root: string, to: string) => Effect.flatMap(lostTo(root, to), ({ paths }) => refuse(paths))

/** The same for a merge, or for a pick or revert, whose `base` is what it is a change from. */
export const refuseLossOfMerge = Effect.fnUntraced(function* (root: string, theirs: string, base: string | null) {
  const from = base === null ? [] : [`--merge-base=${base}`]
  const { code, stdout } = yield* tryGit(['merge-tree', '--write-tree', '-z', ...from, 'HEAD', theirs], { cwd: root })
  // Conflicts are in there too. Without an answer git won't do the merge either.
  if (code <= 1) yield* refuseLoss(root, stdout.split('\0')[0] ?? '')
})

/** What setting all files to those of `to` would replace. */
const lostToReset = Effect.fnUntraced(function* (root: string, to: string) {
  const args = ['diff', '--diff-filter=D', '--ignore-submodules=all', ...RAW, to, '--']
  return yield* findLost(root, readRaw(yield* git(args, { cwd: root })))
})
/** Of those that a stash would replace, it only leaves out what git ignores. */
export const lostToStash = (root: string) => Effect.map(lostToReset(root, 'HEAD'), ({ ignored }) => ignored)
export const refuseLossOfStash = (root: string) => Effect.flatMap(lostToStash(root), refuse)
/** Before what is staged is put in a stash for an abort: git refuses that because of a file that it doesn't know. */
export const refuseLossOfAbort = Effect.fnUntraced(function* (root: string, to: string) {
  const { all } = yield* lostToReset(root, to)
  if (all.length === 0) return
  const staged = new Set((yield* git(['ls-files', '-z'], { cwd: root })).split('\0'))
  yield* refuse(all.filter((path) => !staged.has(path)))
})

/** The same for repeating these commits: each writes what it had, if only for a while. */
export const refuseLossOfRepeat = Effect.fnUntraced(function* (root: string, commits: string) {
  const args = ['log', '--no-merges', '--format=', '--diff-filter=d', ...RAW, commits, '--']
  const passing = readRaw(yield* git(args, { cwd: root })).map(({ path }) => ({ path, id: null }))
  yield* refuse((yield* findLost(root, passing)).paths)
})
