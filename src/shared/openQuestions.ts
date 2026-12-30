import type { Answers, Item, Message, Question, Thread } from './domain.ts'
import { isOwnWords } from './limits.ts'

type Waiting = Pick<Thread, 'handed' | 'queue'>

/**
 * For a message that the user writes now, with all of the chat in front of them. The end of a reply can bring a question,
 * so one that is still being written isn't seen yet.
 */
export const seenIn = (items: ReadonlyArray<Item>) => ({
  upTo:
    items.findLast(
      ({ content, status }) => content._tag !== 'AgentMessage' || content.asks !== undefined || status !== 'running',
    )?.id ?? null,
})

/**
 * The messages of the agent with a question that the user hasn't answered: with a message in the chat, or with one that
 * the agent has but didn't read yet. What the app sends by itself is no answer, nor is Go on.
 */
export const askingIn = (items: ReadonlyArray<Item>, { handed, queue }: Waiting) => {
  const asking = items.filter(({ content }) => content._tag === 'AgentMessage' && content.asks)
  if (asking.length === 0) return asking
  const ids = items.map(({ id }) => id)
  const seenBy = ({ upTo }: Pick<Message, 'upTo'>, at: number) =>
    upTo === undefined ? at : upTo === null ? -1 : ids.indexOf(upTo)
  const seen = Math.max(
    -1,
    ...items.flatMap(({ content }, at) =>
      content._tag === 'UserMessage' && isOwnWords(content) ? [seenBy(content, at)] : [],
    ),
    ...queue.flatMap((message) =>
      handed.includes(message.id) && isOwnWords(message) ? [seenBy(message, items.length)] : [],
    ),
  )
  return asking.filter(({ id }) => ids.indexOf(id) > seen)
}

/** When the last of them came, in milliseconds. Null when there is none. */
export const askedLast = (items: ReadonlyArray<Item>, waiting: Waiting) => {
  const last = askingIn(items, waiting).at(-1)
  return last ? (last.at ?? 0) : null
}

/** What they ask, with ids that differ between messages. */
export const questionsIn = (asking: ReadonlyArray<Item>): ReadonlyArray<Question> =>
  asking.flatMap(({ content, id }) =>
    content._tag === 'AgentMessage' ? (content.asks ?? []).map((it) => ({ ...it, id: `${id}/${it.id}` })) : [],
  )

/** The answers as a message. A single one needs no question with it. */
export const answersAsText = (questions: ReadonlyArray<Question>, answers: Answers) => {
  const said = questions.map(({ id, text }) => ({ text, answer: (answers[id] ?? []).join(', ') }))
  return said.length === 1 ? (said[0]?.answer ?? '') : said.map(({ answer, text }) => `${text}\n${answer}`).join('\n\n')
}
/** What skipping them says. */
export const DECIDE_YOURSELF = 'Decide that yourself.'
