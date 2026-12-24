import { Effect } from 'effect'
import type { ThreadId } from '../../shared/domain.ts'
import { Threads } from '../Threads.ts'
import { titleFrom } from '../title.ts'
import { titleRequest } from './prompt.ts'
import { makeWriter } from './write.ts'

/** What is shorter says it well enough itself. */
const LONG = 32

/** After the first message of a chat: a better name than its first words, unless the user gives it one meanwhile. */
export const makeNamer = Effect.gen(function* () {
  const threads = yield* Threads
  const write = yield* makeWriter
  const scope = yield* Effect.scope

  return Effect.fnUntraced(
    function* (id: ThreadId, message: string) {
      const firstWords = titleFrom(message)
      const { projectId, provider, title } = yield* threads.findThread(id)
      // A model on this computer has the message itself to answer.
      if (message.trim().length <= LONG || title !== firstWords || provider === 'local') return
      const [name = ''] = (yield* write({ projectId, threadId: id }, titleRequest(message))).split('\n')
      const better = titleFrom(name)
      if (better !== '' && (yield* threads.findThread(id)).title === firstWords) yield* threads.renameThread(id, better)
    },
    // The first words will do then.
    (naming) => Effect.forkIn(Effect.ignore(naming), scope),
  )
})
