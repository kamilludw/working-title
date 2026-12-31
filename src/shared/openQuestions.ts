import type { Answers, Approval, Item, ItemContent, Message, Provider, Question, Thread } from './domain.ts'
import { isOwnWords } from './limits.ts'
import { isSlashCommand } from './slashCommand.ts'

type Waiting = Pick<Thread, 'handed' | 'queue'>

/**
 * For a message that the user writes now, with all of the chat in front of them. The end of a reply can bring a question,
 * so one that is still being written isn't seen yet. A fork leaves the lines about a sleep out.
 */
export const seenIn = (items: ReadonlyArray<Item>) => ({
  upTo:
    items.findLast(
      ({ content, status }) =>
        content._tag !== 'Slept' &&
        (content._tag !== 'AgentMessage' || content.asks !== undefined || status !== 'running'),
    )?.id ?? null,
})

type Said = Extract<ItemContent, { _tag: 'AgentMessage' }>
/** Those of them that the user hasn't answered since. */
const openIn = (items: ReadonlyArray<Item>, { handed, queue }: Waiting, isQuestion: (said: Said) => boolean) => {
  const asking = items.filter(({ content }) => content._tag === 'AgentMessage' && isQuestion(content))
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
  const typed = items.findLastIndex(({ content }) => content._tag === 'Answers' && content.typed)
  return asking.filter(({ content, id }) => {
    // A card hides the questions that are open, but not an offer in a reply.
    const isHidden = content._tag === 'AgentMessage' && content.asks !== undefined
    return ids.indexOf(id) > (isHidden ? seen : Math.max(seen, typed))
  })
}

/**
 * The messages of the agent with a question that the user hasn't answered: with a message in the chat, or with one that
 * the agent has but didn't read yet. What the app sends by itself is no answer, nor is Go on.
 */
export const askingIn = (items: ReadonlyArray<Item>, waiting: Waiting) => openIn(items, waiting, ({ asks }) => !!asks)

/**
 * The same for the newest question that offers replies, which is there only while the agent rests. What they typed at a
 * card answers it too.
 */
export const offerIn = (items: ReadonlyArray<Item>, waiting: Waiting) =>
  openIn(items, waiting, ({ replies }) => !!replies).at(-1)
/** As buttons: what each says, and what it sends if that is more. */
export const repliesIn = (
  items: ReadonlyArray<Item>,
  waiting: Waiting,
): ReadonlyArray<{ readonly label: string; readonly sends?: string }> => {
  const last = offerIn(items, waiting)?.content
  if (last?._tag !== 'AgentMessage' || !last.replies) return []
  const replies = last.replies.map((label) => ({ label }))
  if (last.always === undefined) return replies
  const sends = `Yes. From now on in this chat, don’t stop to ask this: “${last.always}” Just go on. Still ask about anything else.`
  return [...replies, { label: 'Yes, and don’t ask this again', sends }]
}

/**
 * When the last of them came, in milliseconds. Null when there is none. While the agent works, or goes on by itself,
 * only what it asks meanwhile counts.
 */
export const askedLast = (items: ReadonlyArray<Item>, waiting: Waiting, rests: boolean) => {
  const last = openIn(items, waiting, ({ asks, replies }) => !!asks || (rests && !!replies)).at(-1)
  return last ? (last.at ?? 0) : null
}

/** What they ask, with ids that differ between messages. */
export const questionsIn = (asking: ReadonlyArray<Item>): ReadonlyArray<Question> =>
  asking.flatMap(({ content, id }) =>
    content._tag === 'AgentMessage' ? (content.asks ?? []).map((it) => ({ ...it, id: `${id}/${it.id}` })) : [],
  )

/** When Claude went on without an answer to all of these. Null when an agent never waited for one. */
export const wentOnIn = (asking: ReadonlyArray<Item>) => {
  const times = asking.map(({ content }) => (content._tag === 'AgentMessage' && content.wentOn) || null)
  return times.includes(null) ? null : (times.at(-1) ?? null)
}

/**
 * The answers as a message, without the questions that have none. The only question needs no words, unless it was asked
 * `longAgo`.
 */
export const answersAsText = (questions: ReadonlyArray<Question>, answers: Answers, longAgo = false) =>
  questions
    .flatMap(({ id, text }) => {
      const answer = (answers[id] ?? []).join(', ')
      return answer === '' ? [] : [questions.length === 1 && !longAgo ? answer : `${text}\n${answer}`]
    })
    .join('\n\n')

/** The questions that a message from the box answers. A command, or a picture, can't be an answer. */
export const answeredBy = (
  { images, text }: Message,
  provider: Provider,
  approvals: ReadonlyArray<Approval>,
): Extract<Approval, { _tag: 'Questions' }> | undefined =>
  provider !== 'claude' || images.length > 0 || isSlashCommand(text)
    ? undefined
    : approvals.find((it) => it._tag === 'Questions')

/** What skipping them says. */
export const DECIDE_YOURSELF = 'Decide that yourself.'
