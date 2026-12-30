import { randomUUID } from 'node:crypto'
import { Clock, Effect, Layer, Schedule, Stream } from 'effect'
import { ItemId, type ThreadId } from '../shared/domain.ts'
import { isAtWork } from './Announcements.ts'
import { AWAKE, GAP } from './steady.ts'
import { Threads } from './Threads.ts'

/** A shorter one is no news. */
const LONG = 5 * 60_000

interface Sleep {
  readonly item: ItemId
  readonly from: number
  readonly until: number
}

/**
 * Tells at each look what to write in the chats that were at work at the look before, when the Mac slept since. The same
 * item again when it had only been awake for a moment.
 */
const makeSleeps = () => {
  let last: { readonly at: number; readonly atWork: ReadonlyArray<ThreadId> } | null = null
  let sleeps: ReadonlyMap<ThreadId, Sleep> = new Map()
  return (now: number, atWork: ReadonlyArray<ThreadId>): ReadonlyArray<readonly [ThreadId, Sleep]> => {
    const before = last
    last = { at: now, atWork }
    if (before === null || now - before.at <= GAP) return []
    sleeps = new Map(
      before.atWork.map((id) => {
        const known = sleeps.get(id)
        const { from, item } =
          known && before.at - known.until < AWAKE ? known : { from: before.at, item: ItemId.make(randomUUID()) }
        return [id, { item, from, until: now }]
      }),
    )
    return [...sleeps].filter(([, { from, until }]) => until - from >= LONG)
  }
}

/** Says in a chat how long its agent stood still. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const threads = yield* Threads
    const look = makeSleeps()
    let atWork: ReadonlyArray<ThreadId> = []
    const lookNow = Effect.gen(function* () {
      for (const [id, { from, item, until }] of look(yield* Clock.currentTimeMillis, atWork))
        yield* threads
          .putItem(id, { id: item, status: 'completed', content: { _tag: 'Slept', from, until } })
          .pipe(Effect.catchCause((cause) => Effect.logWarning('a sleep was not noted', cause)))
    })
    // Also at each change, as the Mac may sleep right after a chat has begun or ended.
    yield* threads.workspace.pipe(
      Stream.runForEach((workspace) =>
        Effect.suspend(() => {
          atWork = workspace.threads.filter(isAtWork).map(({ id }) => id)
          return lookNow
        }),
      ),
      Effect.forkScoped,
    )
    yield* Effect.forkScoped(Effect.repeat(lookNow, Schedule.spaced('20 seconds')))
  }),
)
