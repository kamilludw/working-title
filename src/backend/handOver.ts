import type { Item } from '../shared/domain.ts'
import { CLEARED, restoredText } from '../shared/transcript.ts'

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
