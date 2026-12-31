import { randomUUID } from 'node:crypto'
import { Cause, Clock, Effect, FiberMap, Result } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Item, ItemId, isActive, type ProjectId, queuesForCheck, type ThreadId } from '../../shared/domain.ts'
import { besideSignIn } from '../../shared/limits.ts'
import { type GitHubError, notInIt, type PullRequest } from '../../shared/pullRequest.ts'
import { backOff, goodFor } from '../../shared/pullRequestPace.ts'
import { Rejected } from '../../shared/rejected.ts'
import { waitingNews } from '../../shared/transcript.ts'
import { Exec } from '../Exec.ts'
import { readChanges } from '../git/changes.ts'
import { makeGitHub } from '../github/handlers.ts'
import { noteMerged } from '../overview/pullRequestNews.ts'
import { watchSteady } from '../steady.ts'
import { Threads } from '../Threads.ts'
import { seemsStrange } from '../worktrees/repo.ts'
import { makeAwaiting } from './awaiting.ts'
import type { CareStore, LookedAfter } from './CareStore.ts'
import type { Checks } from './checks.ts'
import { MESSAGES, messageAbout, type News, nextStep, sentTo, toldByUser } from './looking.ts'

/** Further checks that fail are only named: one message has to stay readable. */
const MAX_LOGS = 3
/** Trouble that stays until the user does something. */
const FOR_USER: ReadonlySet<GitHubError['reason']> = new Set(['signedOut', 'sso', 'noGh', 'noRepo'])

/** Whether the chat says so already, below the last message. */
const says = (items: ReadonlyArray<Item>, text: string) =>
  items
    .slice(items.findLastIndex(({ content }) => content._tag === 'UserMessage') + 1)
    .some(({ content }) => content._tag === 'Notice' && content.text === text)

/** Watches pull requests for their chats, and tells the agents what is new. Never changes anything on GitHub itself. */
export const makePullRequestCare = Effect.fnUntraced(function* (store: CareStore, checks: Checks) {
  const threads = yield* Threads
  const sql = yield* SqlClient.SqlClient
  const exec = yield* Exec
  const run = Effect.provideService(Exec, exec)
  const gitHub = makeGitHub()
  const watching = yield* FiberMap.make<ThreadId>()
  const isSteady = yield* watchSteady
  const awaiting = yield* makeAwaiting(store)

  const isFree = Effect.fnUntraced(function* (id: ThreadId) {
    const { archived, queue, state } = yield* threads.findThread(id)
    // Queued messages wait for the user, and would go with the next one.
    const waits = archived || (!isActive(state) && !queuesForCheck(state) && besideSignIn(queue).length > 0)
    // Nobody hears of its checks until then.
    if (waits || state._tag === 'AwaitingApproval') yield* awaiting.letGo(id)
    const isIdle = !waits && !isActive(state) && !checks.isChecking(id)
    return isIdle && (yield* isSteady)
  })
  /** Its last turn was stopped or got no further. What it left half done mustn't be pushed. */
  const waitsForUser = Effect.fnUntraced(function* (id: ThreadId) {
    return (yield* threads.findThread(id)).state._tag === 'Failed' || (yield* threads.isHalted(id))
  })
  const untilFree = (id: ThreadId) =>
    isFree(id).pipe(
      Effect.tap((free) => (free ? Effect.void : Effect.sleep('2 seconds'))),
      Effect.repeat({ until: (free) => free }),
    )

  const readLogs = Effect.fnUntraced(function* (cwd: string, news: News) {
    const failed = news.checks.flatMap(({ action, id }) => (action ? [{ id, jobId: action.jobId }] : []))
    const logs = yield* Effect.forEach(failed.slice(0, MAX_LOGS), ({ id, jobId }) =>
      gitHub.failedLog(cwd, jobId).pipe(
        run,
        Effect.map((log): ReadonlyArray<readonly [string, string]> => [[id, log]]),
        // The agent can look for itself.
        Effect.orElseSucceed(() => []),
      ),
    )
    return new Map(logs.flat())
  })

  /** Does what there is to do. Whether to go on looking. */
  const act = Effect.fnUntraced(function* (id: ThreadId, cwd: string, pullRequest: PullRequest, before: LookedAfter) {
    const since = before.since ?? 0
    const items = yield* checks.itemsOf(id)
    const told = toldByUser(pullRequest, items).filter((key) => !before.seen.includes(key))
    const care = { ...before, seen: [...before.seen, ...told] }
    // Now, as the text no longer matches once somebody answers there.
    if (told.length > 0) yield* store.save(id, { pullRequest: care })
    const sent = sentTo(items, since)
    const { projectId } = yield* threads.findThread(id)
    const allowed = store.botsOf(projectId)
    // What a bot says of a stranger's code can be the stranger's words.
    const bots = allowed.length > 0 && !(yield* run(seemsStrange(cwd))) ? allowed : []
    const step = nextStep(pullRequest, { seen: care.seen, since, sent, now: yield* Clock.currentTimeMillis, bots })
    const remember = (...keys: ReadonlyArray<string>) =>
      store.save(id, { pullRequest: { ...care, seen: [...care.seen, ...keys] } })
    const switchOff = store.save(id, { pullRequest: { ...care, since: null } })
    const name = `Pull request #${pullRequest.number}`
    switch (step._tag) {
      case 'Wait':
        return true
      case 'Ask': {
        if (yield* waitsForUser(id)) {
          if (waitingNews(items)?.content.newsOf !== pullRequest.number)
            yield* threads.tell(id, `${name} has news. The agent gets it once you go on.`, {
              newsOf: pullRequest.number,
            })
          return true
        }
        const text = messageAbout(pullRequest, step.news, yield* readLogs(cwd, step.news))
        yield* Effect.gen(function* () {
          // Reading the logs took a while.
          if (!(yield* isFree(id)) || (yield* waitsForUser(id))) return
          // First, as the app may quit in between.
          yield* remember(...step.keys)
          yield* threads
            .sendTurn(id, text, [], 'pullRequest')
            .pipe(Effect.onError(() => store.save(id, { pullRequest: care })))
        }).pipe(Effect.uninterruptible)
        return true
      }
      case 'Tell': {
        const missing = yield* readChanges(cwd, null, 'uncommitted').pipe(
          run,
          Effect.map((changes) => (changes._tag === 'Repository' ? notInIt(changes) : null)),
          Effect.orElseSucceed(() => null),
        )
        yield* remember(...step.keys)
        yield* threads.tell(id, `${name}: ${step.text}${missing === null ? '' : ` ${missing}.`}`)
        return true
      }
      case 'Warn':
        yield* remember(...step.keys)
        yield* threads.tell(id, `${name}: ${step.text}`)
        return true
      case 'GiveUp':
        yield* switchOff
        yield* threads.tell(id, `${name} is no longer looked after: ${MESSAGES} messages, and it still isn’t done.`, {
          waits: true,
        })
        return false
      case 'Over': {
        // First, as the switch says until then that the chat hears of it anyway.
        if (step.state === 'merged') yield* noteMerged(sql, projectId, pullRequest.number)
        yield* switchOff
        const text = `${name} was ${step.state}, so it is no longer looked after.`
        const over = { number: pullRequest.number, branch: pullRequest.head, state: step.state }
        // Then the chat can be finished.
        if (step.state === 'merged') yield* threads.tell(id, text, { over })
        // Quietly: it may well be the user who did that.
        else
          yield* threads.putItem(id, {
            id: ItemId.make(randomUUID()),
            status: 'completed',
            content: { _tag: 'Notice', text, over },
          })
        return false
      }
    }
  })

  const look = Effect.fnUntraced(function* (id: ThreadId) {
    // Undefined until it was read or told: an earlier run of the app may have told it.
    let told: string | null | undefined
    for (let failures = 0; ; ) {
      yield* untilFree(id)
      const { pullRequest: care } = store.of(id)
      if (!care || care.since === null) return
      const { projectId } = yield* threads.findThread(id)
      const read = yield* Effect.gen(function* () {
        const cwd = yield* threads.folderOf({ projectId, threadId: id })
        return { cwd, answer: yield* gitHub.read(cwd, care.number).pipe(run) }
      }).pipe(Effect.result)
      if (Result.isFailure(read)) {
        failures++
        const error = read.failure._tag === 'GitHubError' ? read.failure : null
        // Once may be a hiccup.
        if (error && failures > 1 && FOR_USER.has(error.reason)) {
          const text = `Pull request #${care.number} can’t be looked after for now. ${error.message}`
          const isTold = told === undefined ? says(yield* checks.itemsOf(id), text) : told === text
          if (!isTold) yield* threads.tell(id, text, { waits: true })
          told = text
        }
        yield* Effect.sleep(backOff(failures, error?.reason ?? null))
        continue
      }
      failures = 0
      told = null
      const { answer, cwd } = read.success
      // The user may have written meanwhile.
      if (!(yield* isFree(id))) continue
      if (answer._tag === 'Found') {
        // The agent hears nothing of its checks until the user goes on.
        if (yield* waitsForUser(id)) yield* awaiting.letGo(id)
        else yield* awaiting.seen(id, answer.pullRequest)
        const goesOn = yield* act(id, cwd, answer.pullRequest, care).pipe(
          // It was busy after all, and gets it the next time.
          Effect.catch(() => Effect.succeed(true)),
        )
        if (!goesOn) return
      }
      yield* Effect.sleep(goodFor(answer))
    }
  })
  /** On a full disk nothing can be noted, and there may be room later. The switch is still on. */
  const keepLooking = (id: ThreadId) =>
    look(id).pipe(
      Effect.as(true),
      Effect.catchCauseIf(Cause.hasDies, (cause) =>
        Effect.logError('a pull request could not be looked after', cause).pipe(
          Effect.andThen(Effect.sleep(backOff(1, null))),
          Effect.as(false),
        ),
      ),
      Effect.repeat({ until: (isOver) => isOver }),
    )
  const start = (id: ThreadId) =>
    FiberMap.run(
      watching,
      id,
      keepLooking(id).pipe(
        // The chat was deleted.
        Effect.catchTag('Rejected', () => Effect.void),
        Effect.catchCause((cause) => Effect.logError('a pull request is no longer looked after', cause)),
        Effect.ensuring(awaiting.letGo(id)),
      ),
    )

  for (const { threadId } of store.lookedAfter()) yield* start(threadId)

  yield* threads.beforeLeaving(
    Effect.fnUntraced(function* (id, what) {
      const { pullRequest } = store.of(id)
      // An agent that goes to another folder may come back to the branch.
      if (!pullRequest || what === 'folder') return
      // First, or it would save what it has just seen and so go on.
      yield* FiberMap.remove(watching, id)
      yield* store.save(id, { pullRequest: null })
      if (what === 'project' || pullRequest.since === null) return
      const text = `Pull request #${pullRequest.number} is no longer looked after, as this chat goes on with another branch.`
      yield* Effect.ignore(
        threads.putItem(id, {
          id: ItemId.make(randomUUID()),
          status: 'completed',
          content: { _tag: 'Notice', text },
        }),
      )
    }),
  )

  const lookAfter = Effect.fnUntraced(function* (id: ThreadId, number: number | null) {
    const { projectId } = yield* threads.findThread(id)
    const switchOff = Effect.fnUntraced(function* (id: ThreadId) {
      // First, as it may be remembering what it has just sent.
      yield* FiberMap.remove(watching, id)
      const { pullRequest } = store.of(id)
      if (pullRequest) yield* store.save(id, { pullRequest: { ...pullRequest, since: null } })
    })
    if (number === null) return yield* switchOff(id)
    for (const { pullRequest, threadId } of store.lookedAfter()) {
      if (threadId === id || pullRequest?.number !== number) continue
      const other = yield* Effect.option(threads.findThread(threadId))
      if (other._tag === 'None' || other.value.projectId !== projectId) continue
      if (!other.value.archived)
        return yield* new Rejected({ message: `“${other.value.title}” looks after this pull request already.` })
      yield* switchOff(threadId)
    }
    yield* switchOff(id)
    const { pullRequest: before } = store.of(id)
    const since = yield* Clock.currentTimeMillis
    const seen = before?.number === number ? before.seen : []
    yield* store.save(id, { pullRequest: { number, since, seen } })
    // It was opened again, or its next look tells anew that it is over.
    for (const item of yield* checks.itemsOf(id)) {
      if (item.content._tag !== 'Notice' || item.content.over?.number !== number) continue
      const { over: _, ...content } = item.content
      yield* threads.putItem(id, { ...item, content })
    }
    yield* start(id)
  })

  /** At once, rather than when it would have looked again. */
  const lookNow = (id: ThreadId) => Effect.andThen(FiberMap.remove(watching, id), start(id))

  const hearBot = Effect.fnUntraced(function* (projectId: ProjectId, bot: string, on: boolean) {
    yield* threads.findProject(projectId)
    yield* store.setBot(projectId, bot, on)
    for (const { threadId } of store.lookedAfter()) {
      const thread = yield* Effect.option(threads.findThread(threadId))
      if (thread._tag === 'Some' && thread.value.projectId === projectId) yield* lookNow(threadId)
    }
  })

  const sendNews = Effect.fnUntraced(function* (id: ThreadId) {
    const waiting = waitingNews(yield* checks.itemsOf(id))
    if (!waiting) return
    const { newsOf: _, ...content } = waiting.content
    yield* threads.putItem(id, { ...waiting, content })
    yield* threads.letGoOn(id)
    yield* lookNow(id)
  })

  return { hearBot, lookAfter, sendNews }
})
