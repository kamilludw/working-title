import type { Item } from '../shared/domain.ts'
import { CLEARED } from './Driver.ts'

/** About 15,000 tokens. */
const MAX_LENGTH = 60_000

const lineFor = ({ content, status }: Item): string | null => {
  const outcome = status === 'completed' ? '' : ` (${status})`
  switch (content._tag) {
    case 'UserMessage':
      return `User: ${content.text}`
    case 'AgentMessage':
      return content.text && `Agent: ${content.text}`
    case 'Command':
      return `Agent ran${outcome}: ${content.command}`
    case 'FileChange':
      return `Agent changed${outcome}: ${content.changes.map(({ path }) => path).join(', ')}`
    case 'Tool':
      return `Agent used${outcome}: ${content.name}`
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
  const cleared = items.findLastIndex(({ content }) => content._tag === 'Notice' && content.text === CLEARED)
  const earlier = items.slice(cleared + 1, -1)
  if (earlier.every(({ content }) => content._tag === 'UserMessage' || content._tag === 'Notice')) return null
  const text = earlier.map(lineFor).filter(Boolean).join('\n\n')
  const kept = text.length <= MAX_LENGTH ? text : `[…]\n${text.slice(-MAX_LENGTH).toWellFormed()}`
  return `<earlier_conversation>\nAnother agent worked on this until now. For context:\n\n${kept}\n</earlier_conversation>`
}
