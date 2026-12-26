import { Deferred, Effect, Exit, Fiber, Scope, Stream, SubscriptionRef } from 'effect'
import type { Place } from '../../shared/domain.ts'
import type { Rejected } from '../../shared/rejected.ts'
import { isBranchAction } from '../../shared/rpc/branches.ts'
import { MAX_SAID, type SlowAction, type SlowEvent } from '../../shared/rpc/slowGit.ts'
import type { Desktop } from '../Desktop.ts'
import type { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { runAction } from './actions.ts'
import { runBranchAction } from './branches.ts'
import { requireRoot } from './changes.ts'
import { Stopping } from './git.ts'
import { inTurn } from './turns.ts'

interface Progress {
  /** The end of what was printed. */
  readonly said: string
  /** How long all of that was. */
  readonly length: number
  readonly others: ReadonlyArray<Exclude<SlowEvent, { _tag: 'Said' }>>
  readonly end: Exit.Exit<void, Rejected> | null
}
const NOTHING: Progress = { said: '', length: 0, others: [], end: null }
const withEvent = (now: Progress, event: SlowEvent): Progress =>
  event._tag === 'Said'
    ? { ...now, said: (now.said + event.text).slice(-MAX_SAID), length: now.length + event.text.length }
    : { ...now, others: [...now.others, event] }

interface Running {
  readonly action: SlowAction
  readonly progress: SubscriptionRef.SubscriptionRef<Progress>
  readonly stop: Effect.Effect<void>
}
/** How long git may go on writing files after a Stop. */
const PATIENCE = '1 minute'

/** For somebody who comes back to the window. Later, the files and the commits have to say it. */
const UNTOLD = '1 hour'

/** What answers `SlowGitRpc`. */
export const slowGitHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const services = yield* Effect.context<Exec | Desktop>()
  const scope = yield* Scope.Scope
  /** The last of each place, until somebody has heard how it ended. */
  const running = new Map<string, Running>()
  const keyOf = ({ projectId, threadId }: Place) => `${projectId} ${threadId}`
  const forget = (key: string, one: Running) => {
    if (running.get(key) === one) running.delete(key)
  }

  const follow = (key: string, one: Running) =>
    Stream.suspend(() => {
      let heard = NOTHING
      return SubscriptionRef.changes(one.progress).pipe(
        Stream.takeUntil(({ end }) => end !== null),
        Stream.flatMap((now): Stream.Stream<SlowEvent, Rejected> => {
          const more = now.length - heard.length
          const events: ReadonlyArray<SlowEvent> = [
            ...(more === 0 ? [] : [{ _tag: 'Said' as const, text: now.said.slice(-more) }]),
            ...now.others.slice(heard.others.length),
          ]
          heard = now
          if (now.end === null) return Stream.fromIterable(events)
          forget(key, one)
          return Stream.concat(
            Stream.fromIterable(events),
            Exit.isFailure(now.end) ? Stream.failCause(now.end.cause) : Stream.empty,
          )
        }),
      )
    })

  const start = Effect.fnUntraced(function* (place: Place, action: SlowAction) {
    const key = keyOf(place)
    const progress = yield* SubscriptionRef.make(NOTHING)
    const asked = yield* Deferred.make<void>()
    let hasTakenOver = false
    const work = Effect.gen(function* () {
      const root = yield* Effect.flatMap(threads.folderOf(place), requireRoot)
      const events: Stream.Stream<SlowEvent, Rejected, Exec | Desktop> = isBranchAction(action)
        ? runBranchAction(root, action)
        : runAction(root, action)
      yield* Stream.runForEach(events, (event) =>
        SubscriptionRef.update(progress, (now) => withEvent(now, event)),
      ).pipe(inTurn(root))
    }).pipe(
      Effect.onExit((end) => SubscriptionRef.update(progress, (now) => ({ ...now, end }))),
      Effect.provideContext(services),
      Effect.provideService(Stopping, {
        asked: Deferred.await(asked),
        takeOver: Effect.suspend(() => {
          if (Deferred.isDoneUnsafe(asked)) return Effect.interrupt
          hasTakenOver = true
          return Effect.void
        }),
        givenUp: Effect.sleep(PATIENCE),
      }),
    )
    // Not a part of the request, which ends with the window.
    const fiber = yield* Effect.forkIn(
      Effect.ignoreCause(work).pipe(
        Effect.andThen(Effect.sleep(UNTOLD)),
        Effect.andThen(Effect.sync(() => forget(key, one))),
      ),
      scope,
      // Stopped before its first step, it would never tell that it ended.
      { startImmediately: true },
    )
    const stop = Effect.gen(function* () {
      yield* Deferred.succeed(asked, undefined)
      // It tells by itself how it ends.
      if (hasTakenOver) return
      yield* Fiber.interrupt(fiber)
      forget(key, one)
    })
    const one: Running = { action, progress, stop }
    running.set(key, one)
    return follow(key, one)
  })

  return {
    RunSlowly: ({ action, place }: { readonly place: Place; readonly action: SlowAction }) =>
      Stream.unwrap(start(place, action)),
    ReadRunning: ({ place }: { readonly place: Place }) => Effect.sync(() => running.get(keyOf(place))?.action ?? null),
    FollowRunning: ({ place }: { readonly place: Place }) =>
      Stream.suspend(() => {
        const one = running.get(keyOf(place))
        return one ? follow(keyOf(place), one) : Stream.empty
      }),
    StopRunning: ({ place }: { readonly place: Place }) =>
      Effect.suspend(() => running.get(keyOf(place))?.stop ?? Effect.void),
  }
})
