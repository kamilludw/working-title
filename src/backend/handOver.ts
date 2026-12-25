import type { Item } from '../shared/domain.ts'
import { CLEARED, itemsAfter, restoredText, wasCleared } from '../shared/transcript.ts'
import type { ThreadRow } from './Store.ts'

/** Not what came once the last message that it got was done with: other messages, and files that the user put back. */
const lastKnown = (items: ReadonlyArray<Item>) => {
  const got = items.findLastIndex(({ content, status }) => content._tag === 'UserMessage' && status === 'completed')
  const next = items.findIndex(
    ({ content }, at) => at > got && (content._tag === 'UserMessage' || content._tag === 'FilesRestored'),
  )
  return items[next - 1]?.id ?? null
}

/**
 * What to change in a thread before a message for another account than the last one: that one's conversation is put away
 * as a whole, and the account's own comes back if it has one. Null when there is nothing to change. What the user
 * cleared since is not brought back. The last item is the message.
 */
export const takeUp = (row: ThreadRow, items: ReadonlyArray<Item>): Partial<ThreadRow> | null => {
  const { account, context, providerThreadId, providerThreadOf, sharedSeen } = row
  if (account === providerThreadOf && providerThreadId !== null) return null
  const { [account]: own, ...others } = row.away
  const upTo = row.upTo ?? lastKnown(items)
  const away =
    providerThreadId === null || providerThreadOf === null || upTo === null
      ? others
      : { ...others, [providerThreadOf]: { providerThreadId, sharedSeen, context, upTo } }
  if (own && !wasCleared(itemsAfter(items, own.upTo))) return { ...own, providerThreadOf: account, away }
  if (providerThreadId === null && !own) return null
  return { providerThreadId: null, sharedSeen: null, context: null, upTo: null, away }
}

/** For the first message in a copy of a chat, which has the files that the first chat went on with. */
export const FILES_AS_NOW =
  '<files>\nThe files are as they are now, and may have changes from after this point.\n</files>'

/**
 * What an agent has yet to hear before a message: what was sent since the last one it got, and what the user undid. A
 * new conversation got none, whatever an earlier one did.
 */
export const missedBefore = (items: ReadonlyArray<Item>, message: Item, isNew: boolean) => {
  const earlier = items.slice(
    0,
    items.findIndex(({ id }) => id === message.id),
  )
  const got = earlier.findLastIndex(({ content, status }) =>
    isNew
      ? content._tag === 'Notice' && content.text === CLEARED
      : content._tag === 'UserMessage' && status === 'completed',
  )
  const since = earlier.slice(got + 1).map(({ content }) => content)
  const sent = since.flatMap((content) => (content._tag === 'UserMessage' ? [content] : []))
  const restored = since.flatMap((content) => (content._tag === 'FilesRestored' ? [restoredText(content)] : []))
  const now = message.content._tag === 'UserMessage' ? message.content.text : ''
  // The user may have sent it again.
  const lines = sent
    .filter(({ text }) => !now.includes(text))
    .map(({ by, text }) => `${by ? 'The app' : 'User'}: ${text}`)
  return {
    images: sent.flatMap(({ images = [] }) => images),
    texts: [
      ...(lines.length > 0
        ? [
            `<not_received>\nSent before this message, but it never reached you:\n\n${lines.join('\n\n')}\n</not_received>`,
          ]
        : []),
      ...(restored.length > 0 ? [`<files_restored>\n${restored.join('\n')}\n</files_restored>`] : []),
    ],
  }
}
