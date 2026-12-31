import { Effect } from 'effect'
import { ItemId, type PathChange, type ThreadId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { nameSome } from '../../shared/transcript.ts'
import { beganWith, markStart } from '../worktrees/head.ts'
import {
  changedUnseen,
  changesBetween,
  findTaken,
  paths,
  placeOf,
  QUIET,
  readAbout,
  refOf,
  removeEmptied,
  snapshot,
  writeFiles,
} from './checkpoints.ts'
import { git, tryGit } from './git.ts'
import { refuse } from './overwritten.ts'
import { inTurn } from './turns.ts'

/** Among the checkpoints of a fork: the files that it began with. No item has this name. */
const START = ItemId.make('start')

/** Keeps how the files of a folder are now for its forks. Does nothing outside git. */
export const keepStart = Effect.fn('keepStart')(function* (cwd: string, forks: ReadonlyArray<ThreadId>) {
  const place = yield* placeOf(cwd)
  if (place === null) return
  const { commit } = yield* snapshot(place)
  for (const fork of forks) yield* git([...QUIET, 'update-ref', refOf(fork, START), commit], { cwd: place.root })
})

/** The same with how they were before a message of another thread, if that was kept. */
export const keepBefore = Effect.fn('keepBefore')(function* (
  cwd: string,
  thread: ThreadId,
  message: ItemId,
  fork: ThreadId,
) {
  const kept = yield* tryGit(['rev-parse', '--verify', '--quiet', refOf(thread, message)], { cwd })
  if (kept.code === 0) yield* git([...QUIET, 'update-ref', refOf(fork, START), kept.stdout.trim()], { cwd })
})

/** What a fork began with: `head` is the commit that was checked out. Null for any other thread. */
export const findStart = Effect.fnUntraced(function* (cwd: string, fork: ThreadId) {
  const args = ['log', '-1', '--no-show-signature', '--format=%H%n%P%n%B', refOf(fork, START), '--']
  const { code, stdout } = yield* tryGit(args, { cwd })
  if (code !== 0) return null
  const [commit = '', head = '', ...about] = stdout.split('\n')
  // An older build kept less of it.
  const known = yield* Effect.orElseSucceed(readAbout(about.join('\n').trimEnd()), () => null)
  return known && { commit, head, leftOut: known.leftOut }
})
type Start = NonNullable<Effect.Success<ReturnType<typeof findStart>>>

/** Gives a new worktree these files, as changes that aren't committed. */
export const layStart = Effect.fnUntraced(function* (root: string, { commit, head }: Start) {
  yield* writeFiles(root, commit, yield* changesBetween(root, head, commit))
  yield* Effect.promise(() => markStart(root, commit))
})

/** Whether a fork works in the folder that was made for it with these files. */
export const isWhereItBegan = Effect.fnUntraced(function* (cwd: string, fork: ThreadId) {
  const place = yield* placeOf(cwd)
  const start = place && (yield* findStart(place.root, fork))
  return start !== null && (yield* Effect.promise(() => beganWith(place?.root ?? cwd, start.commit)))
})

/** The files after a three-way merge. Fails when both sides changed the same lines. */
const merge = Effect.fnUntraced(function* (root: string, base: string, ours: string, theirs: string) {
  const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `--merge-base=${base}`]
  const { code, stderr, stdout } = yield* tryGit([...args, ours, theirs], { cwd: root })
  if (code > 1) return yield* new Rejected({ message: stderr.trim() })
  const [tree = '', ...clashing] = paths(stdout)
  if (code === 1)
    return yield* new Rejected({
      message: `Both chats changed ${nameSome([...new Set(clashing)])}. Nothing was merged.`,
    })
  return tree
})

/**
 * Brings what a fork changed since it began to another folder of the repo, where it isn't committed. As a whole or not
 * at all, also when `onChanged` fails. How the files were is kept under `undo`, for `restoreCheckpoint`.
 */
export const mergeFork = Effect.fn('mergeFork')(function* <E, R>(
  fork: { readonly id: ThreadId; readonly folder: string },
  into: { readonly id: ThreadId; readonly folder: string; readonly undo: ItemId },
  onChanged: (changes: ReadonlyArray<PathChange>) => Effect.Effect<void, E, R>,
) {
  const [start, from, to] = yield* Effect.all([
    findStart(into.folder, fork.id),
    placeOf(fork.folder),
    placeOf(into.folder),
  ])
  if (start === null || from === null || to === null)
    return yield* new Rejected({ message: 'The files that this fork began with were not kept.' })
  // Elsewhere, what the main chat hasn't committed would look as if the fork had taken it out.
  if (!(yield* Effect.promise(() => beganWith(from.root, start.commit))))
    return yield* new Rejected({
      message: 'This fork no longer works in the folder that it began in. Nothing was merged.',
    })
  const { root } = to
  return yield* Effect.gen(function* () {
    const theirs = yield* snapshot(from, start.commit)
    if (theirs.leftOut.length > 0)
      return yield* new Rejected({
        message: `Can’t merge ${nameSome(theirs.leftOut)}: too large, not readable, or a repo of its own.`,
      })
    const ours = yield* snapshot(to, start.commit)
    const tree = yield* merge(root, start.commit, ours.commit, theirs.commit)
    const changes = yield* changesBetween(root, ours.commit, tree)
    const changing = new Set(changes.map(({ path }) => path))
    yield* refuse([
      ...(yield* findTaken(root, changes)),
      // The snapshot doesn't have what git is told not to look at.
      ...(yield* changedUnseen(root)).filter((path) => changing.has(path)),
    ])
    const ref = refOf(into.id, into.undo)
    yield* git([...QUIET, 'update-ref', ref, ours.commit], { cwd: root })
    const write = Effect.fnUntraced(function* (from: string, to: string, at: number) {
      const steps = yield* changesBetween(root, from, to)
      yield* writeFiles(root, to, steps)
      const going = steps.flatMap(({ kind, path }) => (kind === 'delete' ? [path] : []))
      yield* Effect.promise(() => removeEmptied(root, into.folder, going, at))
    })
    const began = Date.now()
    yield* Effect.andThen(write(ours.commit, tree, 0), onChanged(changes)).pipe(
      Effect.onError(() =>
        write(tree, ours.commit, began).pipe(
          Effect.andThen(git([...QUIET, 'update-ref', '-d', ref], { cwd: root })),
          Effect.catchCause((cause) => Effect.logError('a merge was not taken back', cause)),
        ),
      ),
    )
  }).pipe(inTurn(root))
}, Effect.uninterruptible)
