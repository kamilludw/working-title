import type { Item, ItemId } from './domain.ts'
import { isGoingOn } from './limits.ts'

/**
 * The messages that asked for something new, newest first, each with those that only made the agent go on with it. These
 * count when nothing was kept for the first in this folder, as when the agent went to a worktree of its own after it.
 */
export type Asked = ReadonlyArray<ReadonlyArray<ItemId>>

/** Not one that is still on its way, as nothing is kept for it yet. */
const heardIn = ({ content, status }: Item) =>
  content._tag === 'UserMessage' && !content.during && status !== 'running' ? content : null
/** With one more message. What the app sends so that the agent mends what came of the last one is in none. */
export const asking = (turns: Asked, item: Item): Asked => {
  const message = heardIn(item)
  if (!message || turns.some((ids) => ids.includes(item.id))) return turns
  const [last, ...older] = turns
  if (last && isGoingOn(message)) return [[...last, item.id], ...older]
  return message.by === undefined || message.by === 'followUp' ? [[item.id], ...turns] : turns
}
/** The message with what a chat's agent was asked for last. */
export const requestIn = (items: ReadonlyArray<Item>) => items.reduce(asking, [])[0]?.[0] ?? null
