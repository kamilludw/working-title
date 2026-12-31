import { Effect, Stream } from 'effect'
import { isActive } from '../../shared/domain.ts'
import { CareRpc } from '../../shared/rpc/care.ts'
import { Threads } from '../Threads.ts'
import type { SetUp } from '../worktrees/setUp.ts'
import { makeCareStore } from './CareStore.ts'
import { makeChecks } from './checks.ts'
import { makePullRequestCare } from './pullRequests.ts'

/** Answers `CareRpc`, and does what is switched on for as long as the app runs, also without a window. */
export const careHandlers = Effect.fnUntraced(function* (setUp: SetUp) {
  const threads = yield* Threads
  const store = yield* makeCareStore
  const checks = yield* makeChecks(store, setUp)
  const pullRequests = yield* makePullRequestCare(store, checks)
  return CareRpc.of({
    WatchCare: () => store.changes,
    SetCheckCommand: Effect.fnUntraced(function* ({ command, projectId }) {
      yield* threads.findProject(projectId)
      yield* store.setCommand(projectId, command.trim() || null)
    }),
    SetFixing: Effect.fnUntraced(function* ({ on, threadId }) {
      const { archived, state } = yield* threads.findThread(threadId)
      yield* store.save(threadId, { fixingSince: on ? Date.now() : null })
      if (on && !archived && !isActive(state) && !checks.isChecking(threadId)) yield* checks.fix(threadId)
    }),
    KeepGoing: ({ going, threadId }) => checks.keepGoing(threadId, going),
    StopCheck: ({ threadId }) => checks.stop(threadId),
    StopSearch: ({ threadId }) => checks.stopSearch(threadId),
    WatchPassed: ({ place }) => Stream.unwrap(Effect.map(threads.folderOf(place), checks.watchPassed)),
    LookAfter: ({ pullRequest, threadId }) => pullRequests.lookAfter(threadId, pullRequest),
    WatchSecondAnswers: () => checks.seconds.changes,
    AskUnseen: ({ other, threadId }) => checks.seconds.ask(threadId, other),
    HearBot: ({ bot, on, projectId }) => pullRequests.hearBot(projectId, bot, on),
    SendNews: ({ threadId }) => pullRequests.sendNews(threadId),
  })
})
