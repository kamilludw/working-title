import type { ContextPart, Item, ItemContent } from '../shared/domain.ts'
import { CLEARED, SUMMARISED } from '../shared/transcript.ts'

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

/** What probably fills the context of an agent that only tells how full it is, the largest first. */
export const estimateParts = (items: ReadonlyArray<Item>, used: number): ReadonlyArray<ContextPart> => {
  const forgotten = items.findLastIndex(
    ({ content }) => content._tag === 'Notice' && [CLEARED, SUMMARISED.claude, SUMMARISED.codex].includes(content.text),
  )
  const counted = new Map<string, number>()
  let total = 0
  for (const { content } of items.slice(forgotten + 1)) {
    const [name, characters] = partOf(content) ?? ['', 0]
    if (characters === 0) continue
    const tokens = characters / CHARACTERS_PER_TOKEN
    counted.set(name, (counted.get(name) ?? 0) + tokens)
    total += tokens
  }
  const scale = Math.min(1, used / total)
  return [...counted, ['Instructions, tools and thinking', Math.max(0, used - total)] as const]
    .map(([name, tokens]) => ({ name, tokens: Math.round(tokens * scale), inside: [] }))
    .filter(({ tokens }) => tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
}
