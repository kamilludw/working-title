import { Effect, Schema, Stream } from 'effect'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import { allSaid, hear, isNamed, MOST_FOUND } from '../bringIn/said.ts'
import type { Found, Heard, Sought } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'
import { each } from './each.ts'
import { readItems } from './history.ts'

const { NullOr, String: Str, Struct, Unknown, optionalKey } = Schema

const PAGE = 100
const MOST_PAGES = 5
/** Of those that may have the words, the newest: each has to be asked about. */
const MOST_ASKED = 100

const Page = Struct({ data: Schema.Array(Unknown), nextCursor: optionalKey(NullOr(Str)) })
const Match = Struct({ thread: Struct({ id: Str }) })
const Occurrence = Struct({ turnId: Str, itemId: Str, snippet: Str })

const pages = Effect.fnUntraced(function* (server: AppServer, method: string, params: object, cancel?: string) {
  const data: Array<unknown> = []
  let cursor: string | null = null
  for (let page = 0; page < MOST_PAGES && (page === 0 || cursor !== null); page++) {
    const answer: typeof Page.Type = yield* server.request(
      method,
      { ...params, limit: PAGE, ...(cursor !== null && { cursor }) },
      Page,
      cancel,
    )
    data.push(...answer.data)
    cursor = answer.nextCursor ?? null
  }
  return { data, cut: cursor !== null }
})

/** Those that may have a word. It is also found in what nobody said, such as the folder that each one begins with. */
const mayHave = Effect.fnUntraced(function* (server: AppServer, searchTerm: string) {
  const params = { searchTerm, sortKey: 'updated_at' }
  const { cut, data } = yield* pages(server, 'thread/search', params, 'thread/search/cancel')
  return { cut, ids: new Set(each(Match, data).map(({ thread }) => thread.id)) }
})

/** As `hear`, asking Codex where each word was said. */
const occurring = Effect.fnUntraced(function* (
  server: AppServer,
  threadId: ConversationId,
  names: string,
  words: ReadonlyArray<string>,
) {
  const lists = yield* Effect.forEach(words, (searchTerm) =>
    Effect.map(pages(server, 'thread/searchOccurrences', { threadId, searchTerm }), ({ data }) =>
      each(Occurrence, data),
    ),
  )
  const said = new Map<string, Heard>()
  for (const [nth, list] of lists.entries()) {
    const word = words[nth] ?? ''
    if (list.length === 0 && !isNamed(names, word)) return null
    for (const { itemId, snippet, turnId } of list) {
      const key = `${turnId} ${itemId}`
      const { text, words } = said.get(key) ?? { text: snippet, words: [] }
      if (!words.includes(word)) said.set(key, { text, words: [...words, word] })
    }
  }
  // Each list goes from old to new.
  let best: Heard = { text: '', words: [] }
  for (const heard of said.values())
    if (
      heard.words.length > best.words.length ||
      (heard.words.length === best.words.length && heard.words[0] === best.words[0])
    )
      best = heard
  return best
})

export const searchConversations = Effect.fnUntraced(function* (
  server: AppServer,
  words: ReadonlyArray<string>,
  among: ReadonlyArray<Sought>,
) {
  const having = yield* Effect.forEach(words, (word) => Effect.map(mayHave(server, word), (it) => ({ ...it, word })), {
    concurrency: 3,
  })
  const likely = among.filter(({ id, names }) => having.every(({ ids, word }) => ids.has(id) || isNamed(names, word)))
  const found = yield* Stream.fromIterable(likely.slice(0, MOST_ASKED)).pipe(
    Stream.mapEffect(
      ({ id, names }) =>
        occurring(server, id, names, words).pipe(
          // It can't tell of older ones, but gives them to read.
          Effect.catch(() => Effect.map(readItems(server, id), ({ items }) => hear(allSaid(items), names, words))),
          // One that it can't read is no reason to find none.
          Effect.orElseSucceed(() => hear([], names, words)),
          Effect.map((heard) => (heard ? [{ ...heard, id }] : [])),
        ),
      { concurrency: 4 },
    ),
    Stream.flattenIterable,
    Stream.take(MOST_FOUND + 1),
    Stream.runCollect,
  )
  const cut = likely.length > MOST_ASKED || having.some(({ cut }) => cut)
  return { found, cut, reading: false } satisfies Found
})
