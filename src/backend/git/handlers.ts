import { Effect, Latch, Option, Queue, Stream } from 'effect'
import { type Asked, asking } from '../../shared/asked.ts'
import { isActive, type Place, type ThreadId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { FileStyle, FileVersion } from '../../shared/rpc/files.ts'
import type { Comparison, DiffOf, QuickAction, ReviewStart } from '../../shared/rpc/git.ts'
import type { Desktop } from '../Desktop.ts'
import type { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { Watch } from '../Watch.ts'
import { runAction } from './actions.ts'
import { findRoot, readChanges, requireRoot } from './changes.ts'
import { readConflict, saveConflict } from './conflicts.ts'
import { makeDiffReader, makeVersionsReader } from './diff.ts'
import { readMovedLines } from './movedLines.ts'
import { seeSince } from './sinceReview.ts'
import { inTurn, listen } from './turns.ts'

/** In milliseconds. A Mac that is busy for a moment is no reason to show what is long gone. */
const LONGEST_REST = 5_000
/**
 * Rests twice as long as the last time took. An agent can change files all the time, and a big repo is slow to read.
 * `hurry` ends the rest, or the next one when it is opened during a read.
 */
export const unhurried = <A, E, R>(read: Effect.Effect<A, E, R>, hurry = Latch.makeUnsafe()) => {
  // Not the time of day, which may be set back.
  let next = 0
  return Effect.gen(function* () {
    yield* Effect.race(Effect.sleep(Math.max(0, next - performance.now())), hurry.await)
    hurry.closeUnsafe()
    const started = performance.now()
    const result = yield* read
    const ended = performance.now()
    next = ended + Math.min(2 * (ended - started), LONGEST_REST)
    return result
  })
}

/** Reads at each of these moments, unhurried, but at once after what the app itself did in the repo: the user waits. */
export const readAt = <A, E, R>(root: string, moments: Stream.Stream<void>, read: Effect.Effect<A, E, R>) =>
  Stream.suspend(() => {
    const hurry = Latch.makeUnsafe()
    const acts = Stream.callback<void>((queue) =>
      listen(root, () => {
        hurry.openUnsafe()
        Queue.offerUnsafe(queue, undefined)
      }),
    )
    const next = unhurried(read, hurry)
    return Stream.merge(moments, acts).pipe(
      // One read for all that happens during another.
      Stream.buffer({ capacity: 1, strategy: 'sliding' }),
      Stream.mapEffect(() => next),
    )
  })

/** What a chat's worktree was started from. Null when nobody said. */
export const wantedBase =
  (threads: Threads['Service']) =>
  ({ threadId }: Place) =>
    Effect.map(
      Stream.runHead(threads.workspace),
      Option.match({
        onNone: () => null,
        onSome: (workspace) => workspace.threads.find(({ id }) => id === threadId)?.worktree?.base ?? null,
      }),
    )

/** The messages that asked a chat's agent for something new, newest first, and again with every next one. */
export const askedIn = (threads: Pick<Threads['Service'], 'watch'>, id: ThreadId) =>
  threads.watch(id).pipe(
    Stream.scan(
      (): Asked => [],
      (turns, event) => {
        if (event._tag === 'Snapshot') return event.items.reduce(asking, [])
        return event._tag === 'ItemUpserted' ? asking(turns, event.item) : turns
      },
    ),
    // The seed.
    Stream.drop(1),
    Stream.changesWith((a, b) => a.join() === b.join()),
  )

/** What answers `GitRpc`, and `WatchMoved`. */
export const gitHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const watch = yield* Watch
  const services = yield* Effect.context<Exec | Desktop>()
  const rootOf = (place: Place) => Effect.flatMap(threads.folderOf(place), requireRoot)
  const baseOf = wantedBase(threads)

  return {
    WatchChanges: ({ place, scope }: { readonly place: Place; readonly scope: 'uncommitted' | 'turn' | 'branch' }) =>
      Effect.all([threads.folderOf(place), baseOf(place)]).pipe(
        Effect.flatMap(([folder, base]) =>
          Effect.map(findRoot(folder), (at) => [folder, base, at?.root ?? folder] as const),
        ),
        Effect.map(([folder, base, root]) => {
          const reading = (scope: Parameters<typeof readChanges>[2]) =>
            readAt(root, watch.changes(root), readChanges(folder, base, scope))
          const { threadId: thread } = place
          const changes =
            scope !== 'turn'
              ? reading(scope)
              : thread === null
                ? Stream.fail(new Rejected({ message: 'Only a chat has a last turn.' }))
                : Stream.switchMap(askedIn(threads, thread), (messages) => reading({ thread, messages }))
          return changes.pipe(
            // Most of what an agent touches is ignored by git or already in the list.
            Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
          )
        }),
        Stream.unwrap,
        Stream.provideContext(services),
      ),
    WatchDiff: ({ place, diff }: { readonly place: Place; readonly diff: DiffOf }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        const read = makeDiffReader(root, diff)
        // A commit never changes.
        const diffs =
          diff.comparison._tag === 'InCommit' ? Stream.fromEffect(read) : readAt(root, watch.changes(root), read)
        return Stream.filter(diffs, (diff) => diff !== null)
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    WatchMoved: ({ comparison, place }: { readonly place: Place; readonly comparison: Comparison }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        const read = Effect.orElseSucceed(readMovedLines(root, comparison), () => [])
        if (comparison._tag === 'InCommit') return Stream.fromEffect(read)
        return readAt(root, watch.changes(root), read).pipe(
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    WatchVersions: ({ diffs, place }: { readonly place: Place; readonly diffs: ReadonlyArray<DiffOf> }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        return readAt(root, watch.changes(root), makeVersionsReader(root, diffs)).pipe(
          Stream.changesWith((a, b) => a.join() === b.join()),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    WatchConflict: ({ path, place }: { readonly place: Place; readonly path: string }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        return readAt(root, watch.changes(root), readConflict(root, path)).pipe(
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    SaveConflict: (it: {
      readonly place: Place
      readonly path: string
      readonly text: string
      readonly version: FileVersion
      readonly style: FileStyle
    }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(it.place)
        return yield* saveConflict(root, it.path, it.text, it.version, it.style).pipe(inTurn(root))
      }).pipe(Effect.provideContext(services)),
    IsWorkedIn: ({ place }: { readonly place: Place }) =>
      Effect.gen(function* () {
        const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
        const active = workspace?.threads.filter(({ state }) => isActive(state)) ?? []
        if (active.length === 0) return false
        return (yield* threads.findBeside(yield* threads.folderOf(place), active)) !== null
      }),
    SeeSinceReview: ({ since, threadId }: { readonly threadId: ThreadId; readonly since: ReviewStart }) =>
      Effect.gen(function* () {
        const { projectId } = yield* threads.findThread(threadId)
        return yield* seeSince(yield* threads.folderOf({ projectId, threadId }), threadId, since)
      }).pipe(Effect.provideContext(services)),
    RunGit: ({ place, action }: { readonly place: Place; readonly action: QuickAction }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        yield* Stream.runDrain(runAction(root, action)).pipe(inTurn(root))
      }).pipe(Effect.provideContext(services)),
  }
})
