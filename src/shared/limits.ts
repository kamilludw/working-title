import type { Errand, Item, Message, Obstacle, UsageLimit } from './domain.ts'
import { CLEARED, toHandOver } from './transcript.ts'

/** Of the account's limits, the one that keeps it from working. */
export const limitReached = (limits: ReadonlyArray<UsageLimit>): UsageLimit | null => {
  const reached = limits.filter(({ percent }) => percent >= 100)
  const general = reached.filter(({ model }) => model === null)
  // All of them have to be over.
  const last = ({ resetsAt }: UsageLimit) => resetsAt ?? Number.MAX_VALUE
  return (general.length > 0 ? general : reached).toSorted((a, b) => last(b) - last(a))[0] ?? null
}

/** The fullest limit that counts for a model, when less than a tenth is left. */
export const limitNear = (
  limits: ReadonlyArray<UsageLimit>,
  modelName: string | null,
  now: number,
): UsageLimit | null => {
  const near = limits.filter(
    ({ model, percent, resetsAt }) =>
      percent > 90 && (resetsAt === null || resetsAt > now) && (model === null || modelName?.includes(model)),
  )
  return near.toSorted((a, b) => b.percent - a.percent)[0] ?? null
}

/** The agent's clock may be a little behind, and too early would only fail again. */
export const continuesAt = (resetsAt: number) => resetsAt + 60_000

/** Why the last turn failed. Null once there is a newer message. */
const failureIn = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(
    ({ content, status }) => content._tag === 'UserMessage' || (content._tag === 'Notice' && status === 'failed'),
  )
  return last?.content._tag === 'Notice' ? last.content : null
}

/** What keeps a thread from going on. */
export const obstacleIn = (items: ReadonlyArray<Item>): Obstacle | null => failureIn(items)?.obstacle ?? null

/**
 * The message that a failure kept from the agent: the user's, or what the user agreed that the agent hears. Not with an
 * obstacle that has its own ways to go on.
 */
export const unsentIn = (items: ReadonlyArray<Item>): (Message & { readonly by?: Errand }) | null => {
  const failure = failureIn(items)
  if (!failure || (failure.obstacle && failure.obstacle._tag !== 'CutOff')) return null
  const last = items.findLast(({ content }) => content._tag === 'UserMessage')
  // It is interrupted when the user stopped it, or when it is still in the queue or the message box.
  if (last?.status !== 'failed' || last.content._tag !== 'UserMessage') return null
  const { by, images = [], text } = last.content
  // What a check or a pull request had to say may no longer be so.
  if (by !== undefined && by !== 'followUp') return null
  return { text, images, ...(by && { by }) }
}

export const GO_ON: Message = { text: 'Go on where you stopped.', images: [] }

/** Makes another agent go on. When none has done anything yet, nothing is handed over, so it gets the messages again. */
export const takeOver = (items: ReadonlyArray<Item>): Message => {
  if (toHandOver(items).length > 0) return GO_ON
  const cleared = items.findLastIndex(({ content }) => content._tag === 'Notice' && content.text === CLEARED)
  const messages = items
    .slice(cleared + 1)
    .flatMap(({ content }) => (content._tag === 'UserMessage' && content.text !== GO_ON.text ? [content] : []))
  if (messages.length === 0) return GO_ON
  return {
    // Once, also when it was sent to more than one agent in vain.
    text: [...new Set(messages.map(({ text }) => text))].join('\n\n'),
    images: [...new Set(messages.flatMap(({ images = [] }) => images))],
  }
}
