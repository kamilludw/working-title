import { Effect, Schema } from 'effect'
import { type Item, PROVIDER_NAMES } from '../../shared/domain.ts'
import { type Conversation, ConversationId } from '../../shared/rpc/bringIn.ts'
import { shorten } from '../bringIn/shorten.ts'
import { ProviderError } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'
import type { ThreadParams } from './config.ts'
import { each } from './each.ts'
import { itemId, translateNotification } from './translate.ts'

const { NullOr, Number: Num, String: Str, Struct, Unknown, optionalKey } = Schema
const nullable = <S extends Schema.Constraint>(schema: S) => optionalKey(NullOr(schema))

const PAGE = 100
const MOST = 500
const MOST_ITEMS = 500
/** How this app has called itself. What it began is either a chat already, or was deleted. */
const OURS = ['hearthside', 'working-title']

const Page = Struct({ data: Schema.Array(Unknown), nextCursor: nullable(Str) })
const Kept = Struct({
  id: ConversationId,
  preview: Str,
  name: nullable(Str),
  cwd: Str,
  /** In seconds. */
  updatedAt: Num,
  originator: nullable(Str),
  parentThreadId: nullable(Str),
  ephemeral: optionalKey(Schema.Boolean),
})
const Turn = Struct({ id: Str, startedAt: nullable(Num), items: Schema.Array(Unknown) })
const Began = Struct({ startedAtMs: nullable(Num) })
const UserMessage = Struct({
  type: Schema.Literal('userMessage'),
  id: Str,
  content: Schema.Array(Struct({ type: Str, text: optionalKey(Str) })),
})

/** Codex in an editor puts what is open there before the message. */
const withoutEditor = (text: string) =>
  text.startsWith('# Context from my IDE setup') ? (text.split(/^## My request for Codex:$/m)[1] ?? text) : text
/** Without a name, all of the first message comes along. */
const titleOf = ({ name, preview }: typeof Kept.Type) => (name || withoutEditor(preview)).trim().slice(0, 200)

/** The conversations in these folders, newest first, without those that the app or an agent began. */
export const listConversations = Effect.fnUntraced(function* (server: AppServer, folders: ReadonlyArray<string>) {
  const kept: Array<Conversation> = []
  let cursor: string | null = null
  for (let read = 0; read < MOST; read += PAGE) {
    const page: typeof Page.Type = yield* server.request(
      'thread/list',
      { cwd: folders, limit: PAGE, sortKey: 'updated_at', ...(cursor !== null && { cursor }) },
      Page,
    )
    for (const thread of each(Kept, page.data)) {
      const { cwd, ephemeral, id, originator, parentThreadId, updatedAt } = thread
      const title = titleOf(thread)
      if (ephemeral || parentThreadId || OURS.includes(originator ?? '') || title === '') continue
      kept.push({ id, title, cwd, at: updatedAt * 1000 })
    }
    cursor = page.nextCursor ?? null
    if (cursor === null) break
  }
  return kept
})

const itemsOf = ({ id: turnId, items, startedAt }: typeof Turn.Type): ReadonlyArray<Item> =>
  items.flatMap((raw): ReadonlyArray<Item> => {
    const at = each(Began, [raw])[0]?.startedAtMs ?? (startedAt ? startedAt * 1000 : null)
    const when = at === null ? {} : { at }
    const [message] = each(UserMessage, [raw])
    if (message) {
      const text = message.content
        .map(({ text, type }) =>
          type === 'text' ? withoutEditor(text ?? '').trim() : /image/i.test(type) ? '[image]' : '',
        )
        .filter(Boolean)
        .join('\n\n')
      const content = { _tag: 'UserMessage', text } as const
      return text === '' ? [] : [{ id: itemId(turnId, message.id), status: 'completed', content, ...when }]
    }
    const event = translateNotification('item/completed', { turnId, item: raw })
    if (event?._tag !== 'ItemUpdated') return []
    const { content } = event.item
    return 'text' in content && content.text === '' ? [] : [{ ...event.item, ...when }]
  })

/** What is in a conversation, which is only read. */
export const readConversation = Effect.fnUntraced(function* (
  server: AppServer,
  id: ConversationId,
  folders: ReadonlyArray<string>,
) {
  const { thread } = yield* server
    .request('thread/read', { threadId: id, includeTurns: false }, Struct({ thread: Kept }))
    .pipe(Effect.mapError(() => gone))
  if (!folders.includes(thread.cwd)) return yield* gone
  let items: ReadonlyArray<Item> = []
  let cursor: string | null = null
  do {
    const page: typeof Page.Type = yield* server.request(
      'thread/turns/list',
      { threadId: id, limit: 50, sortDirection: 'desc', itemsView: 'full', ...(cursor !== null && { cursor }) },
      Page,
    )
    items = [...each(Turn, page.data).reverse().flatMap(itemsOf), ...items]
    cursor = page.nextCursor ?? null
  } while (cursor !== null && items.length < MOST_ITEMS)
  return { cwd: thread.cwd, title: titleOf(thread), items: shorten(items, PROVIDER_NAMES.codex, cursor !== null) }
})
const gone = new ProviderError({ message: 'Codex no longer has this conversation.' })

/**
 * Copies a conversation, which another Codex may be busy with: all of it, or what came before a turn. Gives the name of
 * the copy.
 */
export const forkConversation = Effect.fnUntraced(function* (
  server: AppServer,
  params: ThreadParams,
  id: string,
  beforeTurnId?: string,
) {
  if (beforeTurnId !== undefined) {
    const { data } = yield* server.request(
      'thread/turns/list',
      { threadId: id, limit: 1, sortDirection: 'asc', itemsView: 'notLoaded' },
      Struct({ data: Schema.Array(Struct({ id: Str })) }),
    )
    // The copy would be empty, though the chat may have more: what this one was told together with its first message.
    if (data[0]?.id === beforeTurnId) return yield* new ProviderError({ message: 'Codex has nothing before this.' })
  }
  const { thread } = yield* server.request(
    'thread/fork',
    { ...params, threadId: id, excludeTurns: true, ...(beforeTurnId !== undefined && { beforeTurnId }) },
    Struct({ thread: Struct({ id: Str }) }),
  )
  return thread.id
})
