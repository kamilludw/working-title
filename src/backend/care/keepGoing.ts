import { randomUUID } from 'node:crypto'
import { Clock, Effect, Option, Schedule, Semaphore, Stream, Struct } from 'effect'
import { type Item, ItemId, isActive, queuesForCheck, type Thread, type ThreadId } from '../../shared/domain.ts'
import { NIGHT } from '../../shared/keepGoing.ts'
import { besideSignIn, GO_ON, unsentIn } from '../../shared/limits.ts'
import { momentOf, usedText } from '../../shared/obstacleText.ts'
import { openLineIn } from '../../shared/oneByOne.ts'
import type { Rejected } from '../../shared/rejected.ts'
import { makeSteady } from '../steady.ts'
import { Threads, type Work } from '../Threads.ts'
import type { WeekUse } from '../weekUse.ts'
import type { CareStore } from './CareStore.ts'
import { mayBuildOn } from './fixing.ts'
import { firstNext, type Going, LONGEST_WAIT, minding, nextRound, roundsIn, type Why, wasShort } from './rounds.ts'

/** How long the agent is left alone once the app is back. */
const AFTER_START = 60_000

const clock = (now: number) => new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** What the agent gets each round. */
const roundText = ({ isGiven, until, week }: Going, now: number) =>
  week?._tag === 'Last'
    ? `The app sends this. ${usedText(week.used)} is used and the rest is for the user, so this is the last round. Start nothing new, and no subagents. Bring what you began to a point where it can rest, then say in at most five lines what is done, what isn’t, and what isn’t committed.`
    : `The app sends this. The user asked you to keep going${isGiven ? ` until ${momentOf(until)}` : ''}; it is ${clock(now)} now, and they may not be here to answer. Set no timer for that: the app sends you on.
Go on with what was asked for and isn’t done or checked yet. Where there is a choice, take what is easiest to undo.
If nothing of that is left, or only what the user has to decide, start no other work: begin your reply with the line “Nothing left.”, then at most three lines on what you chose for the user, what is unfinished and what you need from them.`

const REASONS: Record<Why, string> = {
  done: '',
  time: '',
  empty: ' The last two changed nothing.',
  week: '',
  limit: ' The plan limit lasts too long.',
  failed: ' An error ended it.',
}
export const endText = (why: Why, rounds: number, now: number) =>
  `Kept going until ${clock(now)}, ${rounds} ${rounds === 1 ? 'round' : 'rounds'}.${REASONS[why]}`

/** Sends the agents of chats on, round after round, for as long as the user wants. */
export const makeKeepGoing = Effect.fnUntraced(function* (
  store: CareStore,
  {
    hasChanged,
    isChecking,
    itemsOf,
    weekUse,
    whenDone,
  }: {
    readonly hasChanged: (work: Work) => Effect.Effect<boolean, Rejected>
    readonly isChecking: (id: ThreadId) => boolean
    readonly itemsOf: (id: ThreadId) => Effect.Effect<ReadonlyArray<Item>, Rejected>
    readonly weekUse: WeekUse
    /** Once nothing is left. The chat waits for this. */
    readonly whenDone: (id: ThreadId, going: Going) => Effect.Effect<unknown>
  },
) {
  const threads = yield* Threads
  const scope = yield* Effect.scope
  /** So that nothing is sent once it was switched off. */
  const acting = yield* Semaphore.make(1)
  const goingOf = (id: ThreadId) => store.of(id).going
  const switchOff = (id: ThreadId) => Effect.andThen(store.save(id, { going: null }), threads.cancelLeave(id))

  const start = yield* Clock.currentTimeMillis
  for (const { going, threadId } of store.kept()) {
    const { next } = going
    // Whatever it waited for ended with the app, as did a turn.
    const at = Math.max(next._tag === 'At' ? next.at : 0, start + AFTER_START)
    yield* store.save(threadId, { going: { ...going, next: { _tag: 'At', at } } })
  }

  /** One that starts anew within hours is waited for, so that its end is no reason to stop. */
  const usedBy = (thread: Thread, now: number) => weekUse(thread, now + LONGEST_WAIT)

  /** Looks how much is left as the user switches it on, which mustn't wait for that. */
  const noteWeek = (id: ThreadId) =>
    Effect.gen(function* () {
      const thread = yield* threads.findThread(id)
      const used = yield* usedBy(thread, yield* Clock.currentTimeMillis)
      yield* Effect.suspend(() => {
        const going = goingOf(id)
        return used && going && going.week === undefined
          ? store.save(id, { going: minding(going, used, thread) })
          : Effect.void
      }).pipe(acting.withPermit)
    }).pipe(Effect.ignore)

  const tellWhy = Effect.fnUntraced(function* (id: ThreadId, going: Going, why: Why, more = '') {
    const text = endText(why, roundsIn(yield* itemsOf(id), going.since), yield* Clock.currentTimeMillis) + more
    const isFailure = why === 'limit' || why === 'failed'
    // The user has heard of the first failure already.
    if (going.tries > 0 || !isFailure) return yield* threads.tell(id, text, isFailure ? { waits: true } : undefined)
    yield* threads.putItem(id, {
      id: ItemId.make(randomUUID()),
      status: 'completed',
      content: { _tag: 'Notice', text },
    })
  })

  /** Whose turn it is. The line of a list that failed comes first, as the others may build on it. */
  const nextIn = ({ id, projectId, queue }: Thread, items: ReadonlyArray<Item>): 'line' | 'queue' | 'round' => {
    if (openLineIn(items) !== null) return 'line'
    const isChecked = store.of(id).fixingSince !== null && store.commandOf(projectId) !== null
    return besideSignIn(queue).length > 0 && (!isChecked || mayBuildOn(items)) ? 'queue' : 'round'
  }

  const send = Effect.fnUntraced(function* (id: ThreadId, going: Going) {
    const thread = yield* threads.findThread(id)
    const [first] = besideSignIn(thread.queue)
    // It goes by itself, and the turn after it leads here again.
    if (first?.at !== undefined) return
    yield* store.save(id, { going })
    yield* threads.letGoOn(id)
    const now = yield* Clock.currentTimeMillis
    const items = yield* itemsOf(id)
    const round = (text: string) => threads.sendTurn(id, text, [], 'keepGoing', undefined, going.since)
    switch (nextIn(thread, items)) {
      case 'line':
        return yield* unsentIn(items) ? threads.sendAgain(id) : round(GO_ON.text)
      case 'queue':
        return yield* threads.sendQueued(id, undefined, true)
      case 'round':
        return yield* round(roundText(going, now))
    }
  })

  /** Does what is next in a chat whose agent does nothing. Whether it only waits, so that this is no end yet. */
  const go: (thread: Thread, going: Going, now: number, failed?: boolean) => Effect.Effect<boolean, Rejected> =
    Effect.fnUntraced(function* (thread, going, now, failed = false) {
      const { id } = thread
      const items = yield* itemsOf(id)
      const round = items.findLast(({ content }) => content._tag === 'UserMessage')
      if (!round) return false
      const isEmpty =
        going.next._tag === 'AfterTurn' &&
        wasShort(items, going.since) &&
        !(yield* hasChanged({ threadId: id, since: round.id }).pipe(Effect.orElseSucceed(() => false)))
      const isQueued = nextIn(thread, items) !== 'round'
      const found = nextRound(going, thread, items, isEmpty, now, failed, isQueued)
      if (found._tag === 'Stay') return true
      const step =
        found._tag === 'Send' && !isQueued
          ? { ...found, going: minding(found.going, yield* usedBy(thread, now), thread) }
          : found
      const after = yield* Effect.gen(function* () {
        // Finding out took a while.
        const current = goingOf(id)
        if (current === null || isActive((yield* threads.findThread(id)).state)) return false
        if (current !== going) return current
        switch (step._tag) {
          case 'Wait':
            yield* store.save(id, { going: step.going })
            return true
          case 'End':
            yield* switchOff(id)
            yield* tellWhy(
              id,
              going,
              step.why,
              going.week?._tag === 'Last' && step.why === 'week' ? ` ${usedText(going.week.used)} is used.` : '',
            )
            if (step.why === 'done') yield* whenDone(id, going)
            return false
          case 'Send':
            yield* send(id, step.going).pipe(
              Effect.catch(({ message }) =>
                Effect.gen(function* () {
                  // The user was faster.
                  if (isActive((yield* threads.findThread(id)).state)) return
                  yield* switchOff(id)
                  yield* tellWhy(id, { ...going, tries: 1 }, 'failed', ` ${message}`)
                }),
              ),
            )
            return false
        }
      }).pipe(acting.withPermit, Effect.uninterruptible)
      // The user gave another time meanwhile, or the first look at the week came back.
      return typeof after === 'boolean' ? after : yield* go(thread, after, now, failed)
    })

  /** At the end of a turn, and of what followed it. */
  const afterTurn = Effect.fnUntraced(function* (
    id: ThreadId,
    next: Going['next'] = { _tag: 'AfterTurn' },
    failed = false,
  ) {
    const before = goingOf(id)
    const thread = yield* threads.findThread(id)
    if (!before || thread.archived || isActive(thread.state)) return false
    const going: Going = { ...before, next: thread.planning ? { _tag: 'AfterTurn' } : next }
    yield* store.save(id, { going })
    if (thread.planning) return false
    const waits = yield* go(thread, going, yield* Clock.currentTimeMillis, failed)
    if (!waits || thread.state._tag !== 'Idle') return waits
    // Switched off meanwhile, nothing would end its rest.
    return yield* Effect.suspend(() =>
      goingOf(id) === null ? Effect.succeed(false) : Effect.as(threads.unsettle(id, 'resting'), true),
    ).pipe(acting.withPermit)
  })

  /** A plan is for the user to answer, so nothing is due any more. */
  const stopWaiting = (id: ThreadId, going: Going) =>
    Effect.suspend(() =>
      goingOf(id) === going ? store.save(id, { going: { ...going, next: { _tag: 'AfterTurn' } } }) : Effect.void,
    ).pipe(acting.withPermit, Effect.as(false))

  const end = Effect.fnUntraced(function* (id: ThreadId) {
    yield* switchOff(id).pipe(acting.withPermit)
    // Its check still decides.
    if (!queuesForCheck((yield* threads.findThread(id)).state)) yield* threads.settle(id)
  })
  /** It may have been deleted since. */
  const endQuietly = (id: ThreadId) =>
    Effect.suspend(() => (goingOf(id) === null ? Effect.void : end(id))).pipe(
      Effect.catchCause((cause) => Effect.logWarning('a chat may still be kept going', cause)),
    )

  const isSteady = makeSteady()
  const lookAll = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const mayGo = isSteady(now)
    const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
    for (const thread of workspace.threads) {
      const { archived, id, planning, state } = thread
      const going = goingOf(id)
      if (!going || !mayGo || archived || isActive(state) || isChecking(id)) continue
      // Only the end of a turn says what is next, but the time can be over without one.
      if (going.next._tag === 'AfterTurn' && now < going.until) continue
      yield* (planning && now < going.until ? stopWaiting(id, going) : go(thread, going, now)).pipe(
        Effect.flatMap((waits) => (waits ? Effect.void : threads.settle(id))),
        Effect.catchCause((cause) => Effect.logWarning('a chat was not kept going', cause)),
      )
    }
  })
  // Often, because a timer for the exact moment would be late after the computer slept.
  yield* Effect.forkScoped(Effect.repeat(lookAll, Schedule.spaced('5 seconds')))

  // The same moment as that of a “Continue at …”.
  yield* threads.lifted.pipe(
    Stream.runForEach((id) =>
      Effect.gen(function* () {
        const going = goingOf(id)
        if (going?.next._tag !== 'At') return
        yield* store.save(id, { going: { ...going, next: { _tag: 'At', at: yield* Clock.currentTimeMillis } } })
      }).pipe(
        acting.withPermit,
        Effect.catchCause((cause) => Effect.logWarning('a chat waits for a limit that is over', cause)),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* threads.interrupted.pipe(Stream.runForEach(endQuietly), Effect.forkScoped({ startImmediately: true }))
  yield* threads.workspace.pipe(
    Stream.runForEach((workspace) =>
      Effect.forEach(
        workspace.threads.filter(({ archived }) => archived),
        ({ id }) => endQuietly(id),
        { discard: true },
      ),
    ),
    Effect.forkScoped,
  )
  // The Mac has to stay awake for what is next. On battery only for what its state says goes on soon.
  yield* Stream.zipLatestWith(store.changes, threads.workspace, (_, workspace) =>
    workspace.threads.some(({ id }) => (goingOf(id)?.next._tag ?? 'AfterTurn') !== 'AfterTurn'),
  ).pipe(
    Stream.changes,
    Stream.switchMap((waits) => (waits ? Stream.fromEffect(threads.awaited(Effect.never)) : Stream.empty)),
    Stream.runDrain,
    Effect.forkScoped,
  )

  return {
    /** Whether the end of a good turn isn't the end yet. */
    decides: ({ id, planning }: Pick<Thread, 'id' | 'planning'>) => goingOf(id) !== null && !planning,
    /** Whether the user has heard of the trouble that a chat is in. */
    triesAgain: ({ id }: Pick<Thread, 'id'>) => (goingOf(id)?.tries ?? 0) > 0,
    afterTurn: (id: ThreadId, failed = false) =>
      afterTurn(id, undefined, failed).pipe(
        Effect.catchCause((cause) => Effect.as(Effect.logWarning('a chat was not kept going', cause), false)),
      ),
    /** `until` is null when the user gave no time. Null ends it. */
    set: Effect.fnUntraced(function* (id: ThreadId, wanted: { readonly until: number | null } | null) {
      if (wanted === null) return yield* end(id)
      const now = yield* Clock.currentTimeMillis
      const { archived, state } = yield* threads.findThread(id)
      const before = goingOf(id)
      const time = wanted.until === null ? null : { until: wanted.until, isGiven: true }
      const going: Going = {
        // Whoever asks for more when little is left wants that used.
        ...(before
          ? Struct.omit(before, ['week'])
          : {
              since: now,
              until: now + NIGHT,
              isGiven: false,
              hasWaited: false,
              empty: 0,
              tries: 0,
              next: { _tag: 'AfterTurn' },
            }),
        ...time,
      }
      yield* store.save(id, { going }).pipe(acting.withPermit)
      yield* Effect.forkIn(noteWeek(id), scope)
      if (before || archived || isActive(state) || isChecking(id)) return
      if (!(yield* afterTurn(id, firstNext(state, now)))) yield* threads.settle(id)
    }),
  }
})
export type KeepGoing = Effect.Success<ReturnType<typeof makeKeepGoing>>
