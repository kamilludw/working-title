import { lstat } from 'node:fs/promises'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Conflict } from '../../shared/rpc/conflicts.ts'
import type { FileVersion } from '../../shared/rpc/files.ts'
import type { ConflictSide } from '../../shared/rpc/git.ts'
import { Desktop } from '../Desktop.ts'
import { readContent, saveText } from '../files/files.ts'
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

const failed = (error: unknown) =>
  error instanceof Rejected ? error : new Rejected({ message: error instanceof Error ? error.message : String(error) })

export const readConflict = Effect.fnUntraced(function* (root: string, path: string) {
  yield* fileIn(root, path)
  const { current, incoming, isOpen } = yield* readCopies(root, path)
  if (!isOpen) return { _tag: 'Solved' } satisfies Conflict
  const modes = [current?.mode, incoming?.mode]
  if (modes.includes(SUBMODULE)) return { _tag: 'Submodule' } satisfies Conflict
  const sides: Conflict = { _tag: 'Sides', current: current !== undefined, incoming: incoming !== undefined }
  if (!current || !incoming || modes.includes(LINK)) return sides
  const content = yield* Effect.tryPromise({ try: () => readContent(root, path), catch: failed })
  // Git can't mark anything in a binary file: it leaves the first side there.
  return content._tag === 'Text' ? content : sides
})

export const saveConflict = Effect.fnUntraced(function* (
  root: string,
  path: string,
  text: string,
  version: FileVersion,
) {
  if (!(yield* readCopies(root, path)).isOpen)
    return yield* new Rejected({ message: `${path} has no conflict by now.` })
  return yield* Effect.tryPromise({ try: () => saveText(root, path, text, version), catch: failed })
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
  if (!isOpen) return yield* new Rejected({ message: `${path} has no conflict by now.` })
  if (yield* isEdited(root, path, [current?.id, incoming?.id])) yield* (yield* Desktop).trash(yield* fileIn(root, path))
  const taken = side === 'current' ? current : incoming
  if (taken === undefined) return yield* onPaths(root, ['rm', '-q', '--ignore-unmatch'], [path])
  yield* git(['checkout-index', '--force', `--stage=${STAGES[side]}`, '-z', '--stdin'], {
    cwd: root,
    input: `${path}\0`,
  })
  yield* onPaths(root, ['add', '-A'], [path])
})
