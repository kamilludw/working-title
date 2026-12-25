import type { Answers, Item, Question } from './domain.ts'

/** The messages of the agent with a question that the user hasn't answered. What the app sends by itself is no answer. */
export const askingIn = (items: ReadonlyArray<Item>) =>
  items
    .slice(items.findLastIndex(({ content }) => content._tag === 'UserMessage' && content.by === undefined) + 1)
    .filter(({ content }) => content._tag === 'AgentMessage' && content.asks)

/** What they ask, with ids that differ between messages. */
export const openQuestions = (items: ReadonlyArray<Item>): ReadonlyArray<Question> =>
  askingIn(items).flatMap(({ content, id }) =>
    content._tag === 'AgentMessage' ? (content.asks ?? []).map((it) => ({ ...it, id: `${id}/${it.id}` })) : [],
  )

/** The answers as a message. A single one needs no question with it. */
export const answersAsText = (questions: ReadonlyArray<Question>, answers: Answers) => {
  const said = questions.map(({ id, text }) => ({ text, answer: (answers[id] ?? []).join(', ') }))
  return said.length === 1 ? (said[0]?.answer ?? '') : said.map(({ answer, text }) => `${text}\n${answer}`).join('\n\n')
}
/** What skipping them says. */
export const DECIDE_YOURSELF = 'Decide that yourself.'
