import type { Item, ItemId, Message } from './domain.ts'
import { isGoingOn, isOwnWords } from './limits.ts'
import { beginsTurn, STOPPED } from './transcript.ts'

/** What the user asked last and what came of it, for another agent to answer too. */
export interface Answered {
  /** Where the question begins: what comes before it is all that the other agent gets. */
  readonly first: ItemId
  readonly question: Message
  readonly answer: string
}

/** The text that an agent said last. */
export const saidLast = (items: ReadonlyArray<Item>) =>
  items
    .flatMap(({ content }) => (content._tag === 'AgentMessage' && content.text.trim() !== '' ? [content.text] : []))
    .at(-1) ?? null

/** Whether a turn ended before its agent was done, so that what it said last is no answer. */
export const isCutOff = (items: ReadonlyArray<Item>) =>
  items
    .slice(
      Math.max(
        0,
        items.findLastIndex(({ content }) => content._tag === 'AgentMessage'),
      ),
    )
    .some(
      ({ content, status }) =>
        status === 'interrupted' || (content._tag === 'Notice' && (status === 'failed' || content.text === STOPPED)),
    )

/** What came of the message at `start`, with itself. What the app sent later, such as news of a pull request, has its own. */
const turnAt = (items: ReadonlyArray<Item>, start: number) => {
  const end = items.findIndex(
    (item, at) => at > start && beginsTurn(item) && item.content._tag === 'UserMessage' && !isGoingOn(item.content),
  )
  return items.slice(start, end < 0 ? undefined : end)
}

/** Whether the agent answered the message at `start`, and was done with it. */
export const isAnswered = (items: ReadonlyArray<Item>, start: number) => {
  const since = turnAt(items, start)
  return saidLast(since) !== null && !isCutOff(since)
}

/** Null when nothing was answered, or files were changed: those are for a review. */
export const answeredLast = (items: ReadonlyArray<Item>): Answered | null => {
  const start = items.findLastIndex(
    (item) => beginsTurn(item) && item.content._tag === 'UserMessage' && isOwnWords(item.content),
  )
  const first = items[start]
  if (!first) return null
  const since = turnAt(items, start)
  const answer = saidLast(since)
  if (
    answer === null ||
    isCutOff(since) ||
    items.slice(start).some(({ content, status }) => content._tag === 'FileChange' && status !== 'declined')
  )
    return null
  // Also what they added while the agent worked.
  const asked = since.flatMap(({ content }) => (content._tag === 'UserMessage' && isOwnWords(content) ? [content] : []))
  return {
    first: first.id,
    question: {
      text: asked.map(({ text }) => text).join('\n\n'),
      images: asked.flatMap(({ images = [] }) => images),
    },
    answer,
  }
}
