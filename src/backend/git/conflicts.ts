import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { findConflicts } from '../../shared/conflictMarks.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { Conflict } from '../../shared/rpc/conflicts.ts'
import type { FileStyle, FileVersion } from '../../shared/rpc/files.ts'
import type { ConflictSide } from '../../shared/rpc/git.ts'
import { Desktop } from '../Desktop.ts'
import { readNow, rejected, saveText } from '../files/files.ts'
import { isBinary } from './changes.ts'
import { fileIn } from './diff.ts'
import { git, onPaths } from './git.ts'

const STAGES = { current: 2, incoming: 3 } as const
const [LINK, SUBMODULE] = ['120000', '160000']

/** The copies that git has of a file with a conflict, by side. Both are undefined when there is no conflict. */
const readCopies = Effect.fnUntraced(function* (root: string, path: string) {
  const listed = yield* git(['ls-files', '--unmerged', '-z', '--', path], {
    cwd: root,
    env: { GIT_LITERAL_PATHSPECS: '1' },
  })
  const copies = listed.split('\0').flatMap((line) => {
    const [, mode = '', id = '', stage] = /^(\d+) (\w+) (\d)\t/.exec(line) ?? []
    return stage === undefined || !line.endsWith(`\t${path}`) ? [] : [{ mode, id, stage: Number(stage) }]
  })
  const at = (wanted: number) => copies.find(({ stage }) => stage === wanted)
  return { isOpen: copies.length > 0, current: at(STAGES.current), incoming: at(STAGES.incoming) }
})

export const readConflict = Effect.fnUntraced(function* (root: string, path: string) {
  yield* fileIn(root, path)
  const { current, incoming, isOpen } = yield* readCopies(root, path)
  if (!isOpen) return { _tag: 'Solved' } satisfies Conflict
  const modes = [current?.mode, incoming?.mode]
  if (modes.includes(SUBMODULE)) return { _tag: 'Submodule' } satisfies Conflict
  const sides: Conflict = { _tag: 'Sides', current: current !== undefined, incoming: incoming !== undefined }
  if (!current || !incoming || modes.includes(LINK)) return sides
  // The repo can say that git may not merge a file, as is usual for lockfiles. Then nothing is marked in it either.
  const [, , merge = ''] = (yield* git(['check-attr', '-z', 'merge', '--', path], { cwd: root })).split('\0')
  if (['unset', 'binary'].includes(merge)) return sides
  const { content, writeNumber } = yield* Effect.tryPromise({ try: () => readNow(root, path), catch: rejected(path) })
  // Git can't mark anything in a binary file: it leaves the first side there.
  return content._tag === 'Text' ? { ...content, writeNumber } : sides
})

/** Also when somebody staged the file meanwhile: what the user typed last has to go somewhere. */
export const saveConflict = (root: string, path: string, text: string, version: FileVersion, style: FileStyle) =>
  Effect.tryPromise({ try: () => saveText(root, path, text, version, style), catch: rejected(path) })

const hasMarks = async (at: string) => {
  if (!(await lstat(at)).isFile()) return false
  const content = await readFile(at)
  if (isBinary(content)) return false
  const { conflicts, loose } = findConflicts(content.toString())
  return conflicts.length + loose > 0
}
/** Fails when one of these has a conflict and still its marks: staged, git would commit them. */
export const refuseMarks = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
  const listed = (yield* git(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: root })).split('\0')
  const conflicted = paths.filter((path) => listed.includes(path))
  // One that is gone or can't be read has none.
  const marked = yield* Effect.filter(conflicted, (path) =>
    Effect.promise(() => hasMarks(join(root, path)).catch(() => false)),
  )
  if (marked.length > 0) return yield* new Rejected({ message: `Conflict marks are left in ${marked.join(', ')}` })
})

/** Whether somebody changed the file since git put a copy there. */
const isEdited = Effect.fnUntraced(function* (root: string, path: string, copies: ReadonlyArray<string | undefined>) {
  const at = yield* fileIn(root, path)
  const isFile = yield* Effect.promise(() =>
    lstat(at).then(
      (it) => it.isFile(),
      () => false,
    ),
  )
  if (!isFile) return false
  const id = (yield* git(['hash-object', '--', path], { cwd: root })).trim()
  return !copies.includes(id)
})

export const takeSide = Effect.fnUntraced(function* (root: string, path: string, side: ConflictSide) {
  const { current, incoming, isOpen } = yield* readCopies(root, path)
  if (!isOpen) return yield* new Rejected({ message: `${path} has no conflict any more.` })
  if (yield* isEdited(root, path, [current?.id, incoming?.id])) yield* (yield* Desktop).trash(yield* fileIn(root, path))
  const taken = side === 'current' ? current : incoming
  if (taken === undefined) return yield* onPaths(root, ['rm', '-q', '--ignore-unmatch', '--sparse'], [path])
  yield* git(['checkout-index', '--force', `--stage=${STAGES[side]}`, '-z', '--stdin'], {
    cwd: root,
    input: `${path}\0`,
  })
  yield* onPaths(root, ['add', '-A', '--sparse'], [path])
})
