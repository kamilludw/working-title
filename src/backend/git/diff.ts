import { createHash } from 'node:crypto'
import { lstat, readFile, readlink, realpath } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { type Comparison, type Diff, type DiffOf, endsInFiles, type Picture } from '../../shared/rpc/git.ts'
import type { Exec } from '../Exec.ts'
import { imageType } from '../files/content.ts'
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

/** What a repo names its objects by. */
type ObjectFormat = 'sha1' | 'sha256'
/** One side of a diff. The same `version` means the same content. */
interface Side {
  readonly version: string
  readonly size: number
  readonly read: Effect.Effect<Buffer, Rejected, Exec>
}
interface Read {
  readonly before: Side | null
  readonly after: Side | null
  readonly format: ObjectFormat
}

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
    case 'SinceMessage':
      return [[`${comparison.commit}:${before}`], []]
    case 'InCommit':
      return [comparison.parent === null ? [] : [`${comparison.parent}:${before}`], [`${comparison.commit}:${path}`]]
  }
}

/** One effect for each diff, as one file that can't be reached says nothing about the others. */
const readSides = Effect.fnUntraced(function* (root: string, diffs: ReadonlyArray<DiffOf>) {
  /** Which of git's copies to compare. The first one that exists counts. */
  const copies = diffs.map(({ comparison, from, path }) => copiesFor(comparison, from ?? path, path))
  const names = copies.flat(2)
  const answers = (yield* git(['cat-file', '-Z', '--batch-check=%(objecttype) %(objectname) %(objectsize)'], {
    cwd: root,
    // The last one only for the length of its name, as there may be no copy.
    input: [...names, 'HEAD^{tree}'].map((name) => `${name}\0`).join(''),
  })).split('\0')
  const format = answers.some((answer) => /^\w+ \w{64} \d+$/.test(answer)) ? 'sha256' : 'sha1'
  const copyOf = (wanted: ReadonlyArray<string>) =>
    wanted
      .map((name): Side | null => {
        const [, id, size] = /^blob (\w+) (\d+)$/.exec(answers[names.indexOf(name)] ?? '') ?? []
        if (id === undefined) return null
        return {
          version: id,
          size: Number(size),
          read: Effect.map(git(['cat-file', 'blob', id], { cwd: root, encoding: 'latin1' }), (bytes) =>
            Buffer.from(bytes, 'latin1'),
          ),
        }
      })
      .find((side) => side !== null) ?? null
  return diffs.map(({ comparison, path }, index) => {
    const [old, now] = copies[index] ?? [[], []]
    const after = endsInFiles(comparison) ? fileSide(root, path) : Effect.succeed(copyOf(now))
    return Effect.map(after, (after): Read => ({ before: copyOf(old), after, format }))
  })
})
const NOTHING: Read = { before: null, after: null, format: 'sha1' }
const readBoth = (root: string, of: DiffOf) =>
  Effect.flatMap(readSides(root, [of]), ([sides]) => sides ?? Effect.succeed(NOTHING))

/** Null for what is not one, such as the text that Git LFS keeps in place of it. */
const pictureOf = (path: string, content: Buffer | null = null): Picture | null => {
  const type = imageType(path)
  if (!content || !type || !isBinary(content)) return null
  return { url: `data:${type};base64,${content.toString('base64')}`, size: content.length }
}

/** As git names it, so that a file is still the same once it is staged. */
const blobId = (content: Buffer, format: ObjectFormat) =>
  createHash(format).update(`blob ${content.length}\0`).update(content).digest('hex')

/** Stands for two sides, by git's names for them. */
const versionOf = (before: Side | null, after: string | null) =>
  createHash('sha1')
    .update(`${before?.version ?? ''} ${after ?? ''}`)
    .digest('hex')
    .slice(0, 16)

const toDiff = Effect.fnUntraced(function* ({ after, before, format }: Read, { from, path }: DiffOf) {
  if (Math.max(before?.size ?? 0, after?.size ?? 0) > MAX_FILE_SIZE) return { _tag: 'TooLarge' } satisfies Diff
  const [old, now] = yield* Effect.forEach([before, after], (side) => side?.read ?? Effect.succeed(null), {
    concurrency: 2,
  })
  const [was, is] = [pictureOf(from ?? path, old), pictureOf(path, now)]
  const ids = { before: old ? blobId(old, format) : null, after: now ? blobId(now, format) : null }
  const version = versionOf(before, ids.after)
  // Every side that is there has to be one.
  if ((was || is) && !old === !was && !now === !is)
    return { _tag: 'Image', before: was, after: is, version } satisfies Diff
  if ((old && isBinary(old)) || (now && isBinary(now))) return { _tag: 'Binary' } satisfies Diff
  return { _tag: 'Text', before: old?.toString() ?? null, after: now?.toString() ?? null, ids, version } satisfies Diff
})

export const readDiff = (root: string, of: DiffOf) => Effect.flatMap(readBoth(root, of), (sides) => toDiff(sides, of))

/** Reads a diff again and again, but only what is new. Null when nothing is. */
export const makeDiffReader = (root: string, of: DiffOf) => {
  let last: string | null = null
  return Effect.gen(function* () {
    if (of.submodule) {
      yield* fileIn(root, of.path)
      const log = yield* git(
        [
          '-c',
          'diff.autoRefreshIndex=false',
          'diff',
          '--no-ext-diff',
          '--no-color',
          '--submodule=log',
          ...comparing(of.comparison),
          '--',
          of.path,
        ],
        {
          cwd: root,
          env: { GIT_LITERAL_PATHSPECS: '1' },
        },
      )
      if (last === log) return null
      last = log
      return { _tag: 'Submodule', log } satisfies Diff
    }
    const sides = yield* readBoth(root, of)
    const version = `${sides.before?.version} → ${sides.after?.version}`
    if (last === version) return null
    const diff = yield* toDiff(sides, of)
    last = version
    return diff
  })
}

/**
 * Reads what stands for each of some diffs: the same for the same two sides, whatever they are a comparison of. Null
 * when a side can't be read.
 */
export const makeVersionsReader = (root: string, diffs: ReadonlyArray<DiffOf>) => {
  /** Files are only read when something was written to them. */
  const known = new Map<string, { readonly version: string; readonly id: string }>()
  const idOf = Effect.fnUntraced(function* ({ comparison, path }: DiffOf, side: Side, format: ObjectFormat) {
    const { read, size, version } = side
    if (!endsInFiles(comparison) || size > MAX_FILE_SIZE) return version
    const last = known.get(path)
    if (last?.version === version) return last.id
    const content = yield* read
    const id = blobId(content, format)
    known.set(path, { version, id })
    return id
  })
  return Effect.gen(function* () {
    const all = yield* readSides(root, diffs)
    return yield* Effect.forEach(diffs, (diff, index) =>
      (all[index] ?? Effect.succeed(NOTHING)).pipe(
        Effect.flatMap(({ after, before, format }) =>
          Effect.map(after === null ? Effect.succeed(null) : idOf(diff, after, format), (now) =>
            versionOf(before, now),
          ),
        ),
        Effect.catchTag('Rejected', () => Effect.succeed(null)),
      ),
    )
  })
}
