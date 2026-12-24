import { lstat, readFile, writeFile } from 'node:fs/promises'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit, type DiffOf } from '../../shared/rpc/git.ts'
import { type Discarded, fingerprintOf, LINE_END, type Lines, type Part } from '../../shared/rpc/parts.ts'
import { ownIndex, QUIET } from './checkpoints.ts'
import { fileIn, readDiff } from './diff.ts'
import { git, tryGit } from './git.ts'

interface Line {
  readonly text: string
  /** What ends it. Empty for the last one. */
  readonly end: string
}
/** The lines of a text as the user sees them: after the last line end there is one more. */
const linesOf = (text: string): ReadonlyArray<Line> => {
  const ends = [...text.matchAll(new RegExp(LINE_END, 'g')), '']
  return text.split(LINE_END).map((line, index) => ({ text: line, end: ends[index]?.[0] ?? '' }))
}
/** Null when the lines have several kinds of ends. */
const commonEnd = (lines: ReadonlyArray<Line>) => {
  const [end, ...others] = new Set(lines.slice(0, -1).map((line) => line.end))
  return end !== undefined && others.length === 0 ? end : null
}

/**
 * `base` with some of its lines replaced by lines of `other`. Null when the file is not there afterwards. With
 * `adapt`, new lines end as those of `base` do.
 */
export const take = (
  base: string | null,
  other: string | null,
  parts: ReadonlyArray<{ readonly out: Lines; readonly in: Lines }>,
  adapt = false,
): string | null => {
  // An empty file has a line to look at, but nothing that could be taken away.
  const old = base === null || base === '' ? [] : linesOf(base)
  const source = other === null ? [] : linesOf(other)
  const end = adapt ? commonEnd(old) : null
  const lines: Array<Line> = []
  let at = 0
  for (const part of parts.toSorted((a, b) => a.out.from - b.out.from)) {
    lines.push(...old.slice(at, part.out.from))
    lines.push(
      ...source.slice(part.in.from, part.in.to).map((line) => (end && line.end ? { text: line.text, end } : line)),
    )
    at = Math.max(at, part.out.to)
  }
  lines.push(...old.slice(at))
  if (old.length === 0 || other === null) {
    // Lines of a file that is new or goes come without what is after its last one, which is no line to anybody.
    const last = (old.length === 0 ? source : old).at(-1)
    const isWhole = lines.at(-1) === last
    if (lines.length === 0 || (isWhole && lines.length === 1 && last?.text === '')) return base === '' ? '' : null
    if (!isWhole) lines.push({ text: '', end: '' })
  }
  const usual = lines.find((line) => line.end !== '')?.end ?? '\n'
  return lines.map((line, index) => line.text + (index === lines.length - 1 ? '' : line.end || usual)).join('')
}

/** As git writes names with special characters. */
const quoted = (name: string) =>
  `"${name
    .replace(/["\\]/g, '\\$&')
    .replace(/[^ -~\u0080-\uffff]/g, (it) => `\\${it.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`

const side = (sign: '-' | '+', text: string) => {
  if (text === '') return { count: 0, body: '' }
  const lines = text.split('\n')
  const isOpen = lines.at(-1) !== ''
  if (!isOpen) lines.pop()
  const body = lines.map((line) => `${sign}${line}\n`).join('')
  return { count: lines.length, body: isOpen ? `${body}\\ No newline at end of file\n` : body }
}
/**
 * What makes `now` of `old`. All of the old text is in it, so that git refuses it for any other. `mode` is that of a
 * file that comes or goes.
 */
export const patchFor = (path: string, old: string | null, now: string | null, mode: string) => {
  const [removed, added] = [side('-', old ?? ''), side('+', now ?? '')]
  const [a, b] = [quoted(`a/${path}`), quoted(`b/${path}`)]
  const range = (count: number) => `${count === 0 ? 0 : 1},${count}`
  return [
    `diff --git ${a} ${b}\n`,
    old === null ? `new file mode ${mode}\n` : now === null ? `deleted file mode ${mode}\n` : '',
    ...(removed.count + added.count === 0
      ? []
      : [
          `--- ${old === null ? '/dev/null' : a}\n+++ ${now === null ? '/dev/null' : b}\n`,
          `@@ -${range(removed.count)} +${range(added.count)} @@\n`,
          removed.body,
          added.body,
        ]),
  ].join('')
}

const LITERAL = { GIT_LITERAL_PATHSPECS: '1' }
const isPlain = (mode: string | undefined) => mode === undefined || mode.startsWith('100')

/** The text that git would stage for a file: a setting can make it store other line ends, for example. */
const stagedForm = (root: string, path: string) =>
  Effect.gen(function* () {
    const env = { ...(yield* ownIndex(root)), ...LITERAL }
    yield* git([...QUIET, 'add', '--', path], { cwd: root, env })
    return yield* git(['cat-file', 'blob', `:0:${path}`], { cwd: root, env })
  }).pipe(Effect.scoped)

/** Keeps a text in git, where it stays for at least two weeks, and gives its hash. */
const keep = (root: string, text: string) =>
  Effect.map(git(['hash-object', '-w', '--stdin'], { cwd: root, input: text }), (hash) => Commit.make(hash.trim()))

const io = <A>(path: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof Rejected ? error : new Rejected({ message: `${path}: ${(error as Error).message}` }),
  })

/** Replaces the text of a file that has to have `old` now. Writes into it, so that its mode and links stay. */
const rewrite = (path: string, at: string, old: string, now: string) =>
  io(path, async () => {
    if (!(await readFile(at)).equals(Buffer.from(old)))
      throw new Rejected({ message: `${path} changed meanwhile. Nothing was done.` })
    await writeFile(at, now)
  })

export const applyParts = Effect.fnUntraced(function* (
  root: string,
  {
    diff,
    how,
    parts,
    seen,
  }: {
    readonly diff: DiffOf
    readonly how: 'stage' | 'unstage' | 'discard'
    readonly parts: ReadonlyArray<Part>
    readonly seen: string
  },
) {
  const { comparison, path } = diff
  const at = yield* fileIn(root, path)
  const onlyWhole = (why: string) => new Rejected({ message: `${path} ${why}, so only all of it can be taken.` })
  if (comparison._tag !== (how === 'unstage' ? 'Staged' : 'Unstaged') || diff.submodule || parts.length === 0)
    return yield* new Rejected({ message: 'There is nothing to take here.' })
  if (how !== 'unstage' && diff.from !== null) return yield* onlyWhole('was renamed')

  const found = yield* readDiff(root, diff)
  if (found._tag !== 'Text') return yield* onlyWhole('is not a small text')
  const { after, before } = found
  if ((yield* Effect.promise(() => fingerprintOf(found))) !== seen)
    return yield* new Rejected({ message: `${path} changed meanwhile. Look at it again first.` })
  // Bytes that were no text have become this character, and would be written as that.
  if (`${before}${after}`.includes('\uFFFD')) return yield* onlyWhole('is not in UTF-8')

  const listed = yield* git(['ls-files', '--stage', '-z', '--', path], { cwd: root, env: LITERAL })
  const [, staged, stage] = /^(\d+) \w+ (\d)\t/.exec(listed) ?? []
  const committed = yield* tryGit(['ls-tree', '-z', 'HEAD', '--', path], { cwd: root, env: LITERAL })
  const [, last] = /^(\d+) blob /.exec(committed.stdout) ?? []
  if (stage !== undefined && stage !== '0')
    return yield* new Rejected({ message: `Solve the conflict in ${path} first.` })
  const info = yield* Effect.promise(() => lstat(at).catch(() => null))
  if (!isPlain(staged) || (how === 'unstage' ? !isPlain(last) : info !== null && !info.isFile()))
    return yield* onlyWhole('is a link')

  const ready = how !== 'unstage' && after !== null ? yield* stagedForm(root, path) : after
  const plain = (text: string | null) => text?.split(LINE_END).join('\n')
  if (plain(ready) !== plain(after)) return yield* onlyWhole('is stored in another form by git')

  const forwards = parts.map((part) => ({ out: part.before, in: part.after }))
  const backwards = parts.map((part) => ({ out: part.after, in: part.before }))

  if (how === 'discard') {
    const now = after === null ? null : take(after, before, backwards, true)
    if (after === null || now === null) return yield* new Rejected({ message: `Discard all of ${path} instead.` })
    const discarded: Discarded = { path, before: yield* keep(root, after), after: yield* keep(root, now) }
    yield* rewrite(path, at, after, now)
    return discarded
  }

  const old = how === 'stage' ? before : after
  const now = how === 'stage' ? take(before, ready, forwards) : take(after, before, backwards)
  if (old === now) return yield* new Rejected({ message: 'There is nothing to take here.' })
  const isExecutable = info !== null && (info.mode & 0o100) !== 0
  const mode = staged ?? (how === 'unstage' ? last : null) ?? (isExecutable ? '100755' : '100644')
  // Neither may the user's settings change white space, nor let it differ.
  const exactly = ['-c', 'apply.whitespace=nowarn', '-c', 'apply.ignoreWhitespace=no']
  yield* git([...exactly, 'apply', '--cached', '-'], { cwd: root, input: patchFor(path, old, now, mode) })
  return null
}, Effect.uninterruptible)

export const putBack = Effect.fnUntraced(function* (root: string, { after, before, path }: Discarded) {
  const at = yield* fileIn(root, path)
  const info = yield* Effect.promise(() => lstat(at).catch(() => null))
  if (info === null || !info.isFile()) return yield* new Rejected({ message: `${path} is not there any more.` })
  const now = (yield* io(path, () => readFile(at))).toString()
  const current = yield* keep(root, now)
  // What an agent did in between, at other lines, stays.
  const { code, stdout } = yield* tryGit(['merge-file', '-p', '--object-id', current, after, before], { cwd: root })
  if (code !== 0)
    return yield* new Rejected({ message: `The same lines of ${path} changed since. Nothing was put back.` })
  yield* rewrite(path, at, now, stdout)
}, Effect.uninterruptible)
