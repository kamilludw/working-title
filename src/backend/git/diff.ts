import { lstat, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Comparison, Diff, DiffOf } from '../../shared/rpc/git.ts'
import type { Exec } from '../Exec.ts'
import { comparing, isBinary, MAX_FILE_SIZE } from './changes.ts'
import { git } from './git.ts'

/** The absolute path of a file in the repo at `root`. Refuses paths that lead out of it or into git's own files. */
export const fileIn = Effect.fnUntraced(function* (root: string, path: string) {
  const at = resolve(root, path)
  const refused = new Rejected({ message: `${path} is not a file of this repository.` })
  if (!at.startsWith(root + sep) || path.split(/[\\/]/).some((part) => part.toLowerCase() === '.git'))
    return yield* refused
  // Null when the folder is gone, and the file with it.
  const [top, folder] = yield* Effect.promise(() =>
    Promise.all([root, dirname(at)].map((it) => realpath(it).catch(() => null))),
  )
  if (top && folder && folder !== top && !folder.startsWith(top + sep)) return yield* refused
  return at
})

/** One side of a diff. The same `version` means the same content. */
interface Side {
  readonly version: string
  readonly size: number
  readonly read: Effect.Effect<Buffer, Rejected, Exec>
}
type Read = Effect.Success<ReturnType<typeof readSides>>

const fileSide = Effect.fnUntraced(function* (root: string, path: string) {
  const at = yield* fileIn(root, path)
  return yield* Effect.promise(async (): Promise<Side | null> => {
    const found = await lstat(at).catch(() => null)
    if (found === null || found.isDirectory()) return null
    const content = async () => {
      // Git stores where a link points to.
      if (found.isSymbolicLink()) return Buffer.from(await readlink(at))
      return found.isFile() ? readFile(at) : Buffer.of(0)
    }
    return {
      version: `${found.ino} ${found.size} ${found.mtimeMs} ${found.ctimeMs}`,
      size: found.size,
      read: Effect.tryPromise({
        try: content,
        catch: () => new Rejected({ message: `${path} can’t be read.` }),
      }),
    }
  })
})

const copiesFor = (
  comparison: Comparison,
  before: string,
  path: string,
): readonly [ReadonlyArray<string>, ReadonlyArray<string>] => {
  switch (comparison._tag) {
    case 'Staged':
      return [[`HEAD:${before}`], [`:0:${path}`]]
    case 'Unstaged':
      // Of a conflicted file there is no staged version, but there is our own.
      return [[`:0:${before}`, `:2:${before}`], []]
    case 'SinceBase':
      return [[`${comparison.commit}:${before}`], []]
    case 'InCommit':
      return [comparison.parent === null ? [] : [`${comparison.parent}:${before}`], [`${comparison.commit}:${path}`]]
  }
}

const readSides = Effect.fnUntraced(function* (root: string, { comparison, from, path }: DiffOf) {
  /** Which of git's copies to compare. The first one that exists counts. */
  const [old, now] = copiesFor(comparison, from ?? path, path)
  const names = [...old, ...now]
  const answers = (yield* git(['cat-file', '-Z', '--batch-check=%(objecttype) %(objectname) %(objectsize)'], {
    cwd: root,
    input: names.map((name) => `${name}\0`).join(''),
  })).split('\0')
  const isFile = comparison._tag === 'Unstaged' || comparison._tag === 'SinceBase'
  const copyOf = (wanted: ReadonlyArray<string>) =>
    wanted
      .map((name): Side | null => {
        const [, id, size] = /^blob (\w+) (\d+)$/.exec(answers[names.indexOf(name)] ?? '') ?? []
        if (id === undefined) return null
        return {
          version: id,
          size: Number(size),
          read: Effect.map(git(['cat-file', 'blob', id], { cwd: root }), (text) => Buffer.from(text)),
        }
      })
      .find((side) => side !== null) ?? null
  return {
    before: copyOf(old),
    after: isFile ? yield* fileSide(root, path) : copyOf(now),
  }
})

const toDiff = Effect.fnUntraced(function* ({ after, before }: Read) {
  if (Math.max(before?.size ?? 0, after?.size ?? 0) > MAX_FILE_SIZE) return { _tag: 'TooLarge' } satisfies Diff
  const [old, now] = yield* Effect.forEach([before, after], (side) => side?.read ?? Effect.succeed(null), {
    concurrency: 2,
  })
  if ((old && isBinary(old)) || (now && isBinary(now))) return { _tag: 'Binary' } satisfies Diff
  return { _tag: 'Text', before: old?.toString() ?? null, after: now?.toString() ?? null } satisfies Diff
})

export const readDiff = (root: string, of: DiffOf) => Effect.flatMap(readSides(root, of), toDiff)

/** Reads a diff again and again, but only what is new. Null when nothing is. */
export const makeDiffReader = (root: string, of: DiffOf) => {
  let last: string | null = null
  return Effect.gen(function* () {
    if (of.submodule) {
      yield* fileIn(root, of.path)
      const log = yield* git(['diff', '--submodule=log', ...comparing(of.comparison), '--', of.path], {
        cwd: root,
        env: { GIT_LITERAL_PATHSPECS: '1' },
      })
      if (last === log) return null
      last = log
      return { _tag: 'Submodule', log } satisfies Diff
    }
    const sides = yield* readSides(root, of)
    const version = `${sides.before?.version} → ${sides.after?.version}`
    if (last === version) return null
    const diff = yield* toDiff(sides)
    last = version
    return diff
  })
}
