import { Clock, Effect, Layer, Option, Schedule as Repeat, Stream } from 'effect'
import { isActive, type QueuedId, type QueuedMessage, type Thread, type ThreadId } from '../shared/domain.ts'
import { continuesAt, FEW_HOURS, LATE, limitOf, mayGoOnAlone, waitsOf } from '../shared/limits.ts'
import { askSignIn } from './awsSignIn.ts'
import { Preferences } from './Preferences.ts'
import { makeSteady } from './steady.ts'
import { Threads } from './Threads.ts'

/**
 * Sends the messages that wait for a moment or a sign-in rather than for a turn, for as long as the app runs. Adds them itself where
 * a plan's limit stops a chat, if the user has switched that on.
 */
export const Continuations = Layer.effectDiscard(
  Effect.gen(function* () {
    const threads = yield* Threads
    const preferences = yield* Preferences
    /** One that can't go waits for the user from then on. */
    const tried = new Set<QueuedId>()
    const tellWhy = Effect.fnUntraced(function* (id: ThreadId, message: QueuedId, why: string) {
      const { archived, queue, state } = yield* threads.findThread(id)
      // The user was faster, and has put it away, sent it or taken it back.
      if (archived || isActive(state) || queue[0]?.id !== message) return
      yield* threads.tell(id, `This chat could not go on. ${why}`, { waits: true })
    })
    /** What a chat goes on with now, if it does. */
    const dueIn = (thread: Thread, now: number) => {
      const { archived, state } = thread
      const [next] = thread.queue
      if (next?.at === undefined || next.at > now || now - next.at > LATE) return null
      const limit = limitOf(thread)
      // Sent before the limit is over, what waits for a sign-in would fail and be gone.
      if (next.signIn !== undefined && limit && continuesAt(limit.resetsAt) > now) return null
      return archived || next.missed || isActive(state) || tried.has(next.id) ? null : next
    }
    const goOn = Effect.fnUntraced(function* (id: ThreadId, next: QueuedMessage) {
      tried.add(next.id)
      yield* threads.sendQueued(id, next.by).pipe(
        Effect.catch(({ message }) => tellWhy(id, next.id, message)),
        // The others are due too.
        Effect.catchCause((cause) => Effect.logWarning('a chat could not go on', cause)),
      )
    })
    const isSteady = makeSteady()
    const sendDue = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const mayGo = isSteady(now)
      const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      for (const thread of workspace.threads) {
        const next = dueIn(thread, now)
        if (next && next.signIn === undefined && mayGo) yield* goOn(thread.id, next)
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning('no chat could go on', cause)))
    // Often, because a timer for the exact moment would be late after the computer slept.
    yield* Effect.forkScoped(Effect.repeat(sendDue, Repeat.spaced('5 seconds')))

    const lookForSignIns = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      const waiting = workspace.threads.flatMap((thread) => {
        const profile = dueIn(thread, now)?.signIn
        return profile === undefined ? [] : [{ id: thread.id, profile }]
      })
      const goOnAfter = Effect.fnUntraced(function* (profile: string, chats: typeof waiting) {
        if ((yield* askSignIn(profile)) !== 'works') return
        for (const { id } of chats) {
          // Asking took a while.
          const thread = yield* Effect.option(threads.findThread(id))
          const next = Option.isSome(thread) ? dueIn(thread.value, now) : null
          if (next?.signIn === profile) yield* goOn(id, next)
        }
      })
      yield* Effect.forEach(
        Map.groupBy(waiting, ({ profile }) => profile),
        ([profile, chats]) => goOnAfter(profile, chats),
        { concurrency: 'unbounded', discard: true },
      )
    }).pipe(Effect.catchCause((cause) => Effect.logWarning('no chat could go on after a sign-in', cause)))
    // Apart from the others, which would wait for `aws` too.
    yield* Effect.forkScoped(Effect.repeat(lookForSignIns, Repeat.spaced('1 minute')))

    yield* threads.limited.pipe(
      Stream.runForEach((id) =>
        Effect.gen(function* () {
          const waits = waitsOf((yield* preferences.current).limits)
          const items = (yield* threads.peek(id))?.items ?? []
          if (mayGoOnAlone(yield* threads.findThread(id), items, waits, yield* Clock.currentTimeMillis))
            yield* threads.continueAfterLimit(id, 'limit')
        }).pipe(Effect.catchCause((cause) => Effect.logWarning('a chat will not go on', cause))),
      ),
      Effect.forkScoped,
    )
    // Another choice also takes back what it would not have added.
    yield* preferences.changes.pipe(
      Stream.map(({ limits }) => waitsOf(limits)),
      Stream.changes,
      Stream.filter((waits) => waits !== 'always'),
      Stream.runForEach((waits) =>
        Effect.gen(function* () {
          const latest = waits === 'off' ? 0 : continuesAt(yield* Clock.currentTimeMillis) + FEW_HOURS
          const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
          for (const thread of workspace.threads)
            for (const { at = 0, by, id } of thread.queue)
              if (by === 'limit' && at > latest) yield* Effect.ignore(threads.unqueueMessage(thread.id, id))
        }),
      ),
      Effect.forkScoped,
    )
  }),
)
