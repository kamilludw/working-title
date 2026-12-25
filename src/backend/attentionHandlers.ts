import { Effect } from 'effect'
import { AttentionRpc } from '../shared/rpc/attention.ts'
import { Preferences } from './Preferences.ts'
import { Store } from './Store.ts'
import { snippetOf, wordsIn } from './search.ts'
import { Threads } from './Threads.ts'

export const attentionHandlers = Effect.gen(function* () {
  const preferences = yield* Preferences
  const store = yield* Store
  const threads = yield* Threads
  return AttentionRpc.of({
    Look: ({ moved, overview, threadIds }) => threads.look(threadIds, moved, overview),
    MarkUnread: ({ threadId }) => threads.setUnread(threadId),
    PinThread: ({ threadId, on }) => threads.pin(threadId, on),
    ArchiveThread: ({ threadId, on }) => threads.archive(threadId, on),
    SearchChats: ({ query }) => {
      const words = wordsIn(query)
      return Effect.map(store.search(words), ({ cut, found }) => ({
        hits: found.map(({ text, ...hit }) => ({ ...hit, snippet: snippetOf(text, words) })),
        cut,
      }))
    },
    WatchPreferences: () => preferences.changes,
    SetPreferences: ({ changes }) => preferences.set(changes),
  })
})
