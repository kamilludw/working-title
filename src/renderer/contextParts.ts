import type { ContextPart, Item, ItemContent } from '../shared/domain.ts'
import { handOver, isCleared, isSummarised, itemsAfter, joinedIn } from '../shared/transcript.ts'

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
  const counted = new Map<string, number>()
  let total = 0
  const count = (name: string, characters: number) => {
    if (characters === 0) return
    const tokens = characters / CHARACTERS_PER_TOKEN
    counted.set(name, (counted.get(name) ?? 0) + tokens)
    total += tokens
  }
  const countAll = (items: ReadonlyArray<Item>) => {
    const forgotten = items.findLastIndex((item) => isCleared(item) || isSummarised(item))
    // Without an answer it never got the message, and the agent from before may have gone on.
    const isAnswered = (at: number) =>
      items
        .slice(at)
        .find(
          ({ content }) =>
            ![
              'Notice',
              'Check',
              'Sent',
              'Did',
              'ThrownAway',
              'FilesRestored',
              'LeftOut',
              'Examples',
              'BugSearch',
              'Reviewed',
              'Slept',
            ].includes(content._tag),
        )?.content._tag !== 'UserMessage'
    const joined = items.findLastIndex(
      ({ content }, at) => content._tag !== 'Merged' && joinedIn(content) !== null && isAnswered(at),
    )
    const hasJoined = joined > forgotten
    // The message that it joined for is before the notice.
    for (const { content } of items.slice(hasJoined ? joined - 1 : forgotten + 1))
      count(...(partOf(content) ?? ['', 0]))
    const notice = hasJoined && items[joined] && joinedIn(items[joined].content)
    if (!notice) return
    const { since } = notice
    const told = itemsAfter(items.slice(0, joined), since)
    const history = handOver(told, notice)
    count('Conversation before it took over', history?.text.length ?? 0)
    if (since !== null) countAll(items.slice(0, joined - told.length))
    // With nothing done before, it got the messages as they are.
    else if (history === null) countAll(items.slice(0, joined - 1))
  }
  countAll(items)
  const scale = Math.min(1, used / total)
  return [...counted, ['Instructions, tools and thinking', Math.max(0, used - total)] as const]
    .map(([name, tokens]) => ({ name, tokens: Math.round(tokens * scale), inside: [] }))
    .filter(({ tokens }) => tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
}
