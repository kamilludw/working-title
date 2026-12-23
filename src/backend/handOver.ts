import type { Item } from '../shared/domain.ts'
import { toHandOver } from '../shared/transcript.ts'

/** About 15,000 tokens. */
const MAX_LENGTH = 60_000

const lineFor = ({ content, status }: Item): string | null => {
  const outcome = status === 'completed' ? '' : ` (${status})`
  switch (content._tag) {
    case 'UserMessage':
      return `User: ${[content.text, content.images && `[images: ${content.images.length}, not included]`].filter(Boolean).join('\n')}`
    case 'AgentMessage':
      return content.text && `Agent: ${content.text}`
    case 'Command':
      return `Agent ran${outcome}: ${content.command}`
    case 'FileChange':
      return `Agent changed${outcome}: ${content.changes.map(({ path }) => path).join(', ')}`
    case 'Tool':
      return `Agent used${outcome}: ${content.name}`
    case 'Plan':
      return `Agent’s plan:\n${content.steps.map(({ status, text }) => `- ${text} (${status})`).join('\n')}`
    case 'Reasoning':
    case 'Notice':
      return null
  }
}

/**
 * What an agent that joins a thread is told about it, or null when no agent has done anything yet. Agents can't open
 * each other's conversations. The last item is the message it is about to get.
 */
export const handOver = (items: ReadonlyArray<Item>) => {
  const earlier = toHandOver(items.slice(0, -1))
  if (earlier.length === 0) return null
  const text = earlier.map(lineFor).filter(Boolean).join('\n\n')
  const kept = text.length <= MAX_LENGTH ? text : `[…]\n${text.slice(-MAX_LENGTH).toWellFormed()}`
  return `<earlier_conversation>\nAnother agent worked on this until now. For context:\n\n${kept}\n</earlier_conversation>`
}
