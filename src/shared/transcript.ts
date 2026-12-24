import type { Approval, Item, ItemContent, ThreadEvent } from './domain.ts'

export interface Transcript {
  readonly items: ReadonlyArray<Item>
  readonly approvals: ReadonlyArray<Approval>
}

export const empty: Transcript = { items: [], approvals: [] }

const MAX_TEXT = 100_000
/** Keeps the end: for logs and command output that is the part people need. */
const clip = (text: string) => (text.length <= MAX_TEXT ? text : `[…]\n${text.slice(-MAX_TEXT)}`)

const append = (content: ItemContent, delta: string): ItemContent => {
  switch (content._tag) {
    case 'AgentMessage':
    case 'Reasoning':
    case 'UserMessage':
    case 'Notice':
    case 'Proposal':
      return { ...content, text: content.text + delta }
    case 'Command':
    case 'Check':
    case 'Tool':
      return { ...content, output: clip(content.output + delta) }
    case 'FileChange':
    case 'FilesRestored':
    case 'Plan':
    case 'Answers':
    case 'Subagent':
      return content
  }
}

/** A finished command may omit the output that was already streamed, so an empty one never erases it. */
const merge = (previous: Item | undefined, next: Item): Item => {
  if (next.content._tag === 'Check') return { ...next, content: { ...next.content, output: clip(next.content.output) } }
  if (next.content._tag !== 'Command') return next
  const streamed = previous?.content._tag === 'Command' ? previous.content.output : ''
  return { ...next, content: { ...next.content, output: clip(next.content.output || streamed) } }
}

/** The one place that knows how events change a transcript; backend and renderer both fold with it. */
export const apply = (state: Transcript, event: ThreadEvent): Transcript => {
  switch (event._tag) {
    case 'Snapshot':
      return { items: event.items, approvals: event.approvals }
    case 'ItemUpserted': {
      const index = state.items.findLastIndex((item) => item.id === event.item.id)
      const item = merge(state.items[index], event.item)
      return { ...state, items: index < 0 ? [...state.items, item] : state.items.with(index, item) }
    }
    case 'ItemDelta': {
      const index = state.items.findLastIndex((item) => item.id === event.itemId)
      const item = state.items[index]
      if (!item) return state
      return { ...state, items: state.items.with(index, { ...item, content: append(item.content, event.text) }) }
    }
    case 'ApprovalAdded':
      return { ...state, approvals: [...state.approvals, event.approval] }
    case 'ApprovalRemoved':
      return { ...state, approvals: state.approvals.filter((approval) => approval.id !== event.id) }
  }
}

/** The notice after which an agent has forgotten the messages before it, because the user asked for that. */
export const CLEARED = 'Claude no longer sees the messages above.'
/** The end of the notice after which an agent only knows what `handOver` told it of what was before. */
export const TAKES_OVER = 'takes over. It gets the messages above, but not what commands and tools returned.'
/** Most of a conversation that is handed over, in characters: about 15,000 tokens. */
export const MAX_HANDED_OVER = 60_000
/** The notices after which an agent only has a summary of what was before. */
export const SUMMARISED = {
  claude: 'Claude summarised the conversation so far to free up space.',
  codex: 'Codex summarised the conversation so far to free up space.',
} as const

/** What an agent that joins a thread has to be told about. Empty when no agent has done anything yet. */
export const toHandOver = (items: ReadonlyArray<Item>) => {
  const cleared = items.findLastIndex(({ content }) => content._tag === 'Notice' && content.text === CLEARED)
  const earlier = items.slice(cleared + 1)
  return earlier.every(({ content }) => ['UserMessage', 'Notice', 'FilesRestored'].includes(content._tag))
    ? []
    : earlier
}
