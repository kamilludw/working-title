import { Effect } from 'effect'
import type { ItemId, ThreadId } from '../../shared/domain.ts'
import { changesBetween, keepFor, placeOf, snapshot } from './checkpoints.ts'

/** Whether a command line may throw away changes for good. With a commit or a stash in it, they may be in that. */
export const mayThrowAway = (command: string) => {
  const has = (words: string) => new RegExp(`(?<![-\\w])(${words})(?![-\\w])`).test(command)
  return has('git') && has('reset|checkout|restore|clean|switch') && !has('commit|stash')
}

/** The files that have something in no commit, as they are now. Null when none has, and outside git. */
export const seeUncommitted = Effect.fn('seeUncommitted')(function* (cwd: string) {
  const place = yield* placeOf(cwd)
  if (place === null) return null
  const { commit } = yield* snapshot(place)
  const changes = yield* changesBetween(place.root, place.head, commit)
  // A deleted file has nothing to lose.
  const paths = changes.flatMap(({ kind, path }) => (kind === 'delete' ? [] : [path]))
  return paths.length === 0 ? null : { root: place.root, commit, paths }
})
type Seen = NonNullable<Effect.Success<ReturnType<typeof seeUncommitted>>>

/** Which of them are gone since, or as in the last commit. Those that were committed meanwhile are as they were. */
export const lostSince = Effect.fn('lostSince')(function* ({ commit, paths, root }: Seen) {
  const place = yield* placeOf(root)
  if (place === null) return []
  // With those of the first look that git ignores by now, or they would seem deleted.
  const now = yield* snapshot(place, commit)
  const namesOf = (from: string) =>
    Effect.map(changesBetween(root, from, now.commit), (all) => new Set(all.map(({ path }) => path)))
  const [changed, uncommitted] = yield* Effect.all([namesOf(commit), namesOf(place.head)])
  const isThere = new Set([...uncommitted, ...now.leftOut])
  return paths.filter((path) => changed.has(path) && !isThere.has(path))
})

/** Keeps those of the first look for `restoreCheckpoint`, as what was before `item`. */
export const keepLost = (seen: Seen, thread: ThreadId, item: ItemId, lost: ReadonlyArray<string>) =>
  keepFor(seen.root, thread, item, seen.commit, lost)
