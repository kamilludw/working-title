import type { ContextPart, Item, ItemContent } from '../shared/domain.ts'
import { CLEARED, MAX_HANDED_OVER, SUMMARISED, TAKES_OVER, toHandOver } from '../shared/transcript.ts'

/** Roughly, for English and code. */
const CHARACTERS_PER_TOKEN = 4
/** Codex cuts off longer output before its model gets it. */
const MOST_OUTPUT = 10_000 * CHARACTERS_PER_TOKEN

const partOf = (content: ItemContent): readonly [name: string, characters: number] | null => {
  switch (content._tag) {
    case 'UserMessage':
      return ['Your messages', content.text.length]
    case 'AgentMessage':
    case 'Proposal':
      return ['Its replies', content.text.length]
    case 'Command':
      return ['Commands and their output', content.command.length + Math.min(content.output.length, MOST_OUTPUT)]
    case 'FileChange':
      return ['File changes', content.changes.reduce((sum, { diff }) => sum + diff.length, 0)]
    case 'Tool':
      return ['Other tools', content.input.length + Math.min(content.output.length, MOST_OUTPUT)]
    default:
      return null
  }
}

/** How much an agent that takes over is told of it: no output, and only which files changed. */
const handedOver = (content: ItemContent) => {
  if (content._tag === 'Command') return content.command.length
  if (content._tag === 'Tool') return content.name.length
  if (content._tag === 'FileChange') return content.changes.reduce((sum, { path }) => sum + path.length, 0)
  return partOf(content)?.[1] ?? 0
}

/** What probably fills the context of an agent that only tells how full it is, the largest first. */
export const estimateParts = (items: ReadonlyArray<Item>, used: number): ReadonlyArray<ContextPart> => {
  const lastNotice = (is: (text: string) => boolean) =>
    items.findLastIndex(({ content }) => content._tag === 'Notice' && is(content.text))
  const forgotten = lastNotice((text) => [CLEARED, SUMMARISED.claude, SUMMARISED.codex].includes(text))
  const joined = lastNotice((text) => text.endsWith(TAKES_OVER))
  // The message that it joined for is before the notice.
  const start = joined > forgotten ? joined - 1 : forgotten + 1
  const counted = new Map<string, number>()
  let total = 0
  const count = (name: string, characters: number) => {
    if (characters === 0) return
    const tokens = characters / CHARACTERS_PER_TOKEN
    counted.set(name, (counted.get(name) ?? 0) + tokens)
    total += tokens
  }
  for (const { content } of items.slice(start)) count(...(partOf(content) ?? ['', 0]))
  if (joined > forgotten) {
    const told = toHandOver(items.slice(0, start)).reduce((sum, { content }) => sum + handedOver(content), 0)
    count('Conversation before it took over', Math.min(told, MAX_HANDED_OVER))
  }
  const scale = Math.min(1, used / total)
  return [...counted, ['Instructions, tools and thinking', Math.max(0, used - total)] as const]
    .map(([name, tokens]) => ({ name, tokens: Math.round(tokens * scale), inside: [] }))
    .filter(({ tokens }) => tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
}
