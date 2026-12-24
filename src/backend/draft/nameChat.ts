import { Effect, Option } from 'effect'
import { NEW_REVIEW, NEW_THREAD, type Thread, type ThreadId } from '../../shared/domain.ts'
import { Threads } from '../Threads.ts'
import { nameFrom, titleFrom } from '../title.ts'
import { titleRequest } from './prompt.ts'
import { makeWriter } from './write.ts'

/** What is shorter says it well enough itself. */
const LONG = 32

/**
 * After the first message of a chat, or of two that get the same one: a better name than its first words, unless the
 * user gives it one meanwhile.
 */
export const makeNamer = Effect.gen(function* () {
  const threads = yield* Threads
  const write = yield* makeWriter
  const scope = yield* Effect.scope

  return Effect.fnUntraced(
    function* (ids: ReadonlyArray<ThreadId>, message: string) {
      if (message.trim().length <= LONG) return
      const firstWords = titleFrom(message)
      const isUnnamed = ({ queue, title }: Thread) =>
        title === firstWords ||
        // It only gets its first words once its worktree is ready.
        ((title === NEW_THREAD || title === NEW_REVIEW) && queue[0]?.text === message)
      const unnamed = Effect.map(
        Effect.forEach(ids, (id) => Effect.option(threads.findThread(id))),
        (found) => found.flatMap(Option.toArray).filter(isUnnamed),
      )
      // A model on this computer has the message itself to answer.
      const writer = (yield* unnamed).find(({ provider }) => provider !== 'local')
      if (!writer) return
      const place = { projectId: writer.projectId, threadId: writer.id }
      const [name = ''] = (yield* write(place, titleRequest(message))).split('\n')
      const better = nameFrom(name)
      if (better !== '') yield* Effect.forEach(yield* unnamed, ({ id }) => threads.renameThread(id, better))
    },
    // The first words will do then.
    (naming) => Effect.forkIn(Effect.ignore(naming), scope),
  )
})
