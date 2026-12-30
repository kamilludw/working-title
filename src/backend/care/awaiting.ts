import { Effect, FiberMap, Stream } from 'effect'
import type { ThreadId } from '../../shared/domain.ts'
import type { PullRequest } from '../../shared/pullRequest.ts'
import { Threads } from '../Threads.ts'
import type { CareStore } from './CareStore.ts'

/** Checks that take longer than that don't keep the Mac awake. */
const LONGEST = '2 hours'
/** What a turn has pushed is seen within two minutes, and GitHub takes a moment to start its checks. */
const AFTER_TURN = '5 minutes'

/** Keeps the Mac awake for the checks of pull requests that chats look after, but not on battery. */
export const makeAwaiting = Effect.fnUntraced(function* (store: CareStore) {
  const threads = yield* Threads
  const pushed = yield* FiberMap.make<ThreadId>()
  const checked = yield* FiberMap.make<ThreadId>()
  /** The commit whose running checks were awaited last, so that the same ones aren't awaited twice. */
  const commits = new Map<ThreadId, string>()

  yield* threads.finished.pipe(
    Stream.filter(({ ended, threadId }) => ended === 'done' && store.of(threadId).pullRequest?.since != null),
    Stream.runForEach(({ threadId }) => FiberMap.run(pushed, threadId, threads.awaited(Effect.sleep(AFTER_TURN)))),
    Effect.forkScoped,
  )
  const letGoChecks = (id: ThreadId) =>
    Effect.suspend(() => {
      commits.delete(id)
      return FiberMap.remove(checked, id)
    })

  return {
    seen: Effect.fnUntraced(function* (id: ThreadId, { checks, headSha }: PullRequest) {
      if (!checks.some(({ state }) => state === 'running')) return yield* letGoChecks(id)
      if (commits.get(id) === headSha) return
      commits.set(id, headSha)
      yield* FiberMap.run(checked, id, threads.awaited(Effect.sleep(LONGEST)))
    }),
    /** It is no longer looked after, or waits for the user. */
    letGo: (id: ThreadId) => Effect.andThen(FiberMap.remove(pushed, id), letGoChecks(id)),
  }
})
