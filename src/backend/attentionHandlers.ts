import { Effect } from 'effect'
import { AttentionRpc } from '../shared/rpc/attention.ts'
import { snippetOf, wordsIn } from '../shared/search.ts'
import { Preferences } from './Preferences.ts'
import { Store } from './Store.ts'
import { Threads } from './Threads.ts'

export const attentionHandlers = Effect.gen(function* () {
  const preferences = yield* Preferences
  const store = yield* Store
  const threads = yield* Threads
  return AttentionRpc.of({
    Look: ({ leftAt, moved, overview, threadIds }) => threads.look(threadIds, moved, overview, leftAt),
    MarkUnread: ({ threadId }) => threads.setUnread(threadId),
    PinThread: ({ threadId, on }) => threads.pin(threadId, on),
    ArchiveThread: ({ threadId, on }) => threads.archive(threadId, on),
    AnswerMove: ({ answer, threadId }) => threads.answerMove(threadId, answer),
    SearchChats: ({ query }) => {
      const words = wordsIn(query)
      return Effect.map(store.search(words), ({ found, ...rest }) => ({
        hits: found.map(({ text, ...hit }) => ({ ...hit, snippet: snippetOf(text, words) })),
        ...rest,
      }))
    },
    WatchPreferences: () => preferences.changes,
    SetPreferences: ({ changes }) => preferences.set(changes),
  })
})
