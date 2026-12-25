import type { Approval, ImageId, Item, ItemContent, ItemId, ThreadEvent } from './domain.ts'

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

/** Not a message that went into a running turn. */
export const beginsTurn = ({ content }: Item) => content._tag === 'UserMessage' && !content.during

/** The check of what the newest message led to. Null while there is none. */
export const checkIn = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(({ content }) => content._tag === 'UserMessage' || content._tag === 'Check')
  return last?.content._tag === 'Check' ? { ...last, content: last.content } : null
}

/** The notice since the newest message that a pull request has news, which waits for the user. */
export const waitingNews = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(
    ({ content }) => content._tag === 'UserMessage' || (content._tag === 'Notice' && content.newsOf !== undefined),
  )
  return last?.content._tag === 'Notice' ? { ...last, content: last.content } : null
}

/**
 * Whether it tells how a chat stands: something the agent said, why it went no further, what the app had to tell, or
 * that the newest `check` failed. `Store.lastWord` has the same in SQL.
 */
export const isLastWord = ({ content, id, status }: Item, check: ReturnType<typeof checkIn>) =>
  content._tag === 'AgentMessage' ||
  content._tag === 'Proposal' ||
  (content._tag === 'Notice' && (content.news === true || status === 'failed')) ||
  (check?.status === 'failed' && id === check.id)

/** The output of a check that has yet to start, as too many others run. */
export const WAITING = 'Waiting for other checks…'
/** The same while another chat may be halfway through a change in its folder. */
export const WAITING_FOR_CHAT = 'Waiting for another chat in this folder…'
export const isWaiting = (output: string) => output === WAITING || output === WAITING_FOR_CHAT

/** The notice after which an agent has forgotten the messages before it, because the user asked for that. */
export const CLEARED = 'Claude no longer sees the messages above.'
/** The end of the notice after which an agent only knows what `handOver` told it of what was before. */
export const TAKES_OVER = 'takes over. It gets the messages above, but not what commands and tools returned.'
/** The same for one that comes back to a conversation of its own. */
export const GOES_ON = 'goes on. It gets what was done meanwhile, but not what commands and tools returned.'
/** What a notice says of an agent that joins: `since` is the last item it knew. Null when it is no such notice. */
export const joinedIn = (content: ItemContent) =>
  content._tag !== 'Notice' ? null : (content.joined ?? (content.text.endsWith(TAKES_OVER) ? { since: null } : null))
/** The end of a command's output for as long as Claude hasn't told how it ended in the background. */
export const STARTED = 'Started in the background.'
/** Most of a conversation that is handed over, in characters: about 15,000 tokens. */
const MAX_HANDED_OVER = 60_000
/** Of that for the user's first message, which mostly says what it is all about. */
const MAX_FIRST = 10_000
/** The same for the newest of what says how it is to be done, when that is further back than the end that goes along. */
const MAX_PINNED = { Proposal: 10_000, Plan: 2_000 }
/** After the notice above when that was too much. */
const leftOut = (hasPlan: boolean, isBack: boolean) =>
  `It gets your first message${isBack ? ' since' : ''}${hasPlan ? ', the plan' : ''} and the latest ones, not all in between.`
/** The lines that number the images. They get longer once it is known which ones go along. */
const ROOM_FOR_IMAGE_LINES = 200
/** The notices after which an agent only has a summary of what was before. */
export const SUMMARISED = {
  claude: 'Claude summarised the conversation so far to free up space.',
  codex: 'Codex summarised the conversation so far to free up space.',
} as const

export const wasCleared = (items: ReadonlyArray<Item>) =>
  items.some(({ content }) => content._tag === 'Notice' && content.text === CLEARED)

/** All of them when nobody knows that one. */
export const itemsAfter = (items: ReadonlyArray<Item>, last: ItemId | null) =>
  items.slice(items.findIndex(({ id }) => id === last) + 1)

/** What an agent that joins a thread has to be told about. Empty when no agent has done anything yet. */
export const toHandOver = (items: ReadonlyArray<Item>) => {
  const cleared = items.findLastIndex(({ content }) => content._tag === 'Notice' && content.text === CLEARED)
  const earlier = items.slice(cleared + 1)
  return earlier.every(({ content }) => ['UserMessage', 'Notice', 'FilesRestored'].includes(content._tag))
    ? []
    : earlier
}

export const restoredText = ({ changes, to }: Extract<ItemContent, { _tag: 'FilesRestored' }>) =>
  `The user put the files back as they were before ${to === null ? 'they last did that' : `the message “${to}”`}. Changed by that: ${changes.map(({ path }) => path).join(', ')}`

const imagesIn = ({ content }: Item) => (content._tag === 'UserMessage' && content.images) || []

/** `attached` are the images that go along, in that order, with the new message's own. */
const imageLine = (images: ReadonlyArray<ImageId>, attached: ReadonlyArray<ImageId>) => {
  const numbers = images.flatMap((id) => (attached.includes(id) ? [attached.indexOf(id) + 1] : []))
  return `[images: ${images.length}, ${numbers.length > 0 ? `attached as number ${numbers.join(', ')}` : 'not included'}]`
}

const lineFor = ({ content, status }: Item, attached: ReadonlyArray<ImageId>): string | null => {
  const outcome = status === 'completed' ? '' : ` (${status})`
  switch (content._tag) {
    case 'UserMessage':
      return `${content.by === undefined ? 'User' : 'The app'}: ${[content.text, content.images && imageLine(content.images, attached)].filter(Boolean).join('\n')}`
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

const textOf = (items: ReadonlyArray<Item>, attached: ReadonlyArray<ImageId>) =>
  items
    .map((item) => lineFor(item, attached))
    .filter(Boolean)
    .join('\n\n')

const firstOf = (items: ReadonlyArray<Item>, attached: ReadonlyArray<ImageId>) =>
  textOf(items.slice(0, items.findIndex(({ content }) => content._tag === 'UserMessage') + 1), attached)

/** How a conversation that is too long is told: its start, and how much room that leaves for its end. */
const startOf = (items: ReadonlyArray<Item>, attached: ReadonlyArray<ImageId>, limit = MAX_HANDED_OVER) => {
  const first = firstOf(items, attached).slice(0, MAX_FIRST).toWellFormed()
  const firstAt = items.findIndex(({ content }) => content._tag === 'UserMessage')
  let start = first
  // The older one first: it makes the end shorter, which can cut off the other.
  const pinned = (['Proposal', 'Plan'] as const)
    .map((tag) => ({ at: items.findLastIndex(({ content }) => content._tag === tag), most: MAX_PINNED[tag] }))
    .sort((one, other) => one.at - other.at)
  for (const { at, most } of pinned) {
    if (at <= firstAt || textOf(items.slice(at), attached).length <= limit - start.length) continue
    const text = textOf(items.slice(at, at + 1), attached)
    start += `\n\n${text.length <= most ? text : `${text.slice(0, most).toWellFormed()}\n[…]`}`
  }
  return { start, room: limit - start.length, hasPlan: start !== first }
}

/**
 * The user's images before the new message, the oldest first, and whether `handOver` still tells which message each
 * belongs to. A message that was sent again has the same ones.
 */
export const imagesToHandOver = (items: ReadonlyArray<Item>) => {
  const earlier = toHandOver(items.slice(0, -1))
  const first = firstOf(earlier, []).length
  const isShort = textOf(earlier, []).length < MAX_HANDED_OVER - ROOM_FOR_IMAGE_LINES
  const { room } = startOf(earlier, [], MAX_HANDED_OVER - ROOM_FOR_IMAGE_LINES)
  const firstAt = earlier.findIndex(({ content }) => content._tag === 'UserMessage')
  const all = earlier.flatMap((item, at) => {
    const images = imagesIn(item)
    const isTold =
      images.length > 0 &&
      (isShort ||
        (at === firstAt && first < MAX_FIRST - ROOM_FOR_IMAGE_LINES) ||
        textOf(earlier.slice(at + 1), []).length < room)
    return images.map((image) => ({ image, isTold }))
  })
  return all.filter(({ image }, at) => all.findLastIndex((other) => other.image === image) === at)
}

/**
 * What an agent that joins a thread is told about it, or null when no agent has done anything yet. Agents can't open
 * each other's conversations. The last item is the message it is about to get. `isBack`: it has a conversation of its
 * own of what was before these.
 */
export const handOver = (items: ReadonlyArray<Item>, attached: ReadonlyArray<ImageId> = [], isBack = false) => {
  const earlier = toHandOver(items.slice(0, -1))
  if (earlier.length === 0) return null
  const all = textOf(earlier, attached)
  const isWhole = all.length <= MAX_HANDED_OVER
  const { hasPlan, room, start } = startOf(earlier, attached)
  const kept = isWhole ? all : `${start}\n\n[…]\n${all.slice(-room).toWellFormed()}`
  const opening = isBack
    ? 'While you were away, another agent went on with this chat:'
    : 'Another agent worked on this until now. For context:'
  const text = `<earlier_conversation>\n${opening}\n\n${kept}\n</earlier_conversation>`
  return { text, leftOut: isWhole ? null : leftOut(hasPlan, isBack) }
}
