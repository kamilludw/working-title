import { Clock, Effect, Layer, Option, Schedule as Repeat, Stream } from 'effect'
import { isActive, type QueuedId, type ThreadId } from '../shared/domain.ts'
import { LATE, mayGoOnAlone } from '../shared/limits.ts'
import { Preferences } from './Preferences.ts'
import { makeSteady } from './steady.ts'
import { Threads } from './Threads.ts'

/**
 * Sends the messages that wait for a moment rather than for a turn, for as long as the app runs. Adds them itself where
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
      yield* threads.tell(id, `This chat could not go on. ${why}`)
    })
    const isSteady = makeSteady()
    const sendDue = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const mayGo = isSteady(now)
      const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      for (const { archived, id, queue, state } of workspace.threads) {
        const [next] = queue
        if (next?.at === undefined || next.at > now || now - next.at > LATE) continue
        if (archived) {
          // It has missed its moment, unless the chat is only deleted, which can be undone.
          if (!(yield* threads.isLeaving(id))) tried.add(next.id)
          continue
        }
        if (!mayGo || isActive(state) || tried.has(next.id)) continue
        tried.add(next.id)
        yield* threads.sendQueued(id, next.by).pipe(
          Effect.catch(({ message }) => tellWhy(id, next.id, message)),
          // The others are due too.
          Effect.catchCause((cause) => Effect.logWarning('a chat could not go on', cause)),
        )
      }
    }).pipe(Effect.catchCause((cause) => Effect.logWarning('no chat could go on', cause)))
    // Often, because a timer for the exact moment would be late after the computer slept.
    yield* Effect.forkScoped(Effect.repeat(sendDue, Repeat.spaced('5 seconds')))

    yield* threads.limited.pipe(
      Stream.runForEach((id) =>
        Effect.gen(function* () {
          if (!(yield* preferences.current).limits.goOn) return
          const items = (yield* threads.peek(id))?.items ?? []
          if (mayGoOnAlone(yield* threads.findThread(id), items, yield* Clock.currentTimeMillis))
            yield* threads.continueAfterLimit(id, 'limit')
        }).pipe(Effect.catchCause((cause) => Effect.logWarning('a chat will not go on', cause))),
      ),
      Effect.forkScoped,
    )
    // Switching it off also takes back what it has added.
    yield* preferences.changes.pipe(
      Stream.filter(({ limits }) => !limits.goOn),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
          for (const thread of workspace.threads)
            for (const { by, id } of thread.queue)
              if (by === 'limit') yield* Effect.ignore(threads.unqueueMessage(thread.id, id))
        }),
      ),
      Effect.forkScoped,
    )
  }),
)
