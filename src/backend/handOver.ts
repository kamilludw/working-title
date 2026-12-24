import type { Item, ItemContent } from '../shared/domain.ts'
import { toHandOver } from '../shared/transcript.ts'

/** About 15,000 tokens. */
const MAX_LENGTH = 60_000

const restoredText = ({ changes, to }: Extract<ItemContent, { _tag: 'FilesRestored' }>) =>
  `The user put the files back as they were before ${to === null ? 'they last did that' : `the message “${to}”`}. Changed by that: ${changes.map(({ path }) => path).join(', ')}`

/** What an agent has to know about the files before its next message, which is the last item. */
export const restoredSince = (items: ReadonlyArray<Item>) => {
  const last = items.slice(0, -1).findLastIndex(({ content }) => content._tag === 'UserMessage')
  const all = items.slice(last + 1).flatMap(({ content }) => (content._tag === 'FilesRestored' ? [content] : []))
  return all.length === 0 ? null : `<files_restored>\n${all.map(restoredText).join('\n')}\n</files_restored>`
}

const lineFor = ({ content, status }: Item): string | null => {
  const outcome = status === 'completed' ? '' : ` (${status})`
  switch (content._tag) {
    case 'UserMessage':
      return `${content.by === undefined ? 'User' : 'The app'}: ${[content.text, content.images && `[images: ${content.images.length}, not included]`].filter(Boolean).join('\n')}`
    case 'AgentMessage':
      return content.text && `Agent: ${content.text}`
    case 'Command':
      return `Agent ran${outcome}: ${content.command}`
    case 'Check':
      return `The app checked with ${content.command}: ${status === 'completed' ? 'passed' : status}`
    case 'FileChange':
      return `Agent changed${outcome}: ${content.changes.map(({ path }) => path).join(', ')}`
    case 'Tool':
      return `Agent used${outcome}: ${content.name}`
    case 'Subagent':
      return `Agent had a subagent do${outcome}: ${content.name}${content.result && `\nIt said: ${content.result}`}`
    case 'FilesRestored':
      return restoredText(content)
    case 'Plan':
      return `Agent’s plan:\n${content.steps.map(({ status, text }) => `- ${text} (${status})`).join('\n')}`
    case 'Proposal':
      return `Agent proposed:\n${content.text}`
    case 'Answers':
      return content.answers
        .map(({ answer, question }) => `Agent asked: ${question}\nUser: ${answer ?? '(skipped)'}`)
        .join('\n')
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
