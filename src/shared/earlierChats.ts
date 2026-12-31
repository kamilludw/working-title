import { type Item, type ItemContent, ItemId, ThreadId } from './domain.ts'
import { toMarkdown } from './markdown.ts'
import { FORKED_FROM, FROM_SUMMARY, isCleared, isSummarised, joinedIn } from './transcript.ts'

/** What an agent finds, and gives back to read it. Without an item only the name of the chat was found. */
export interface FoundPlace {
  readonly threadId: ThreadId
  readonly itemId: ItemId | null
}
export const placeText = ({ itemId, threadId }: FoundPlace) => (itemId === null ? threadId : `${threadId}#${itemId}`)
export const placeIn = (text: string): FoundPlace => {
  const [, threadId = '', itemId] = /^([^#]*)(?:#(.*))?$/s.exec(text.trim()) ?? []
  return { threadId: ThreadId.make(threadId), itemId: itemId ? ItemId.make(itemId) : null }
}

/** What the tool is called in a chat. */
const STEP = 'hearthside · earlier_chats'
export const isLookBack = (content: ItemContent) => content._tag === 'Tool' && content.name === STEP
/** What such a step was for. Null when it isn't one, or doesn't say. */
export const lookIn = (
  content: ItemContent,
):
  | { readonly _tag: 'Words'; readonly words: string }
  | { readonly _tag: 'Place'; readonly place: FoundPlace }
  | null => {
  if (content._tag !== 'Tool' || content.name !== STEP) return null
  let input: { readonly words?: unknown; readonly place?: unknown }
  try {
    input = Object(JSON.parse(content.input))
  } catch {
    return null
  }
  if (typeof input.place === 'string' && input.place !== '') return { _tag: 'Place', place: placeIn(input.place) }
  return typeof input.words === 'string' ? { _tag: 'Words', words: input.words } : null
}

/** What the agent of a chat no longer has of it, but may have: not what the user had it forget. */
export const lostToAgent = (items: ReadonlyArray<Item>) => {
  const start = items.findLastIndex(isCleared) + 1
  const joined = items.findLastIndex(
    ({ content }) =>
      content._tag === 'Notice' &&
      (content.text.startsWith(FROM_SUMMARY) || (joinedIn(content) !== null && !content.text.startsWith(FORKED_FROM))),
  )
  // An agent comes with a message, or goes on from a summary with one, which the notice is below.
  const message = items.slice(0, Math.max(0, joined)).findLastIndex(({ content }) => content._tag === 'UserMessage')
  return items.slice(start, Math.max(start, message, items.findLastIndex(isSummarised)))
}

/** All that an agent reads at once, in characters. */
export const MOST_READ = 20_000
/** Of that for each text of what was found, for all of it with its lists, and for each text of what else was said. */
const MOST_OF = { found: 8_000, whole: 12_000, other: 3_000 }
/** For the lines around it, and those that say that something is left out. */
const ROOM_FOR_REST = 600

/** Without its middle: what a command printed says at its end how it went. */
const shortened = (text: string, most: number) =>
  text.length <= most
    ? text
    : `${text.slice(0, most / 2 - 4).toWellFormed()}\n[…]\n${text.slice(4 - most / 2).toWellFormed()}`

const shortItem = (item: Item, most: number): Item => ({
  ...item,
  content: Object.fromEntries(
    Object.entries(item.content).map(([key, value]) => [
      key,
      typeof value === 'string' && key !== '_tag' ? shortened(value, most) : value,
    ]),
  ) as ItemContent,
})

const isReply = ({ content }: Item) =>
  (content._tag === 'AgentMessage' || content._tag === 'Proposal') && content.text.trim() !== ''
const ran = ({ content }: Item) => content._tag === 'UserMessage' && content.ran !== undefined

const GAP: Item = { id: ItemId.make('gap'), status: 'completed', content: { _tag: 'Notice', text: '[…]' } }

/**
 * What was found in a chat, or else its end, with what the user had asked for there, what was said around it, and the
 * last reply, as that may have undone it. Never what the agent thought, nor the output of what the user ran. Null when
 * that isn't there.
 */
export const readingOf = (title: string, all: ReadonlyArray<Item>, found: ItemId | null) => {
  const items = all.filter(({ content }) => content._tag !== 'Reasoning')
  const at = found === null ? items.length - 1 : items.findIndex(({ id }) => id === found)
  const it = items[at]
  if (!it) return null
  const target = shortItem(it, MOST_OF.found)
  const itemAt = (index: number) => {
    const item = items[index]
    return item && (index === at ? target : shortItem(item, MOST_OF.other))
  }
  /** Below the title. */
  const textOf = (items: ReadonlyArray<Item>) => {
    const text = toMarkdown({ title: '', items }, { full: (item) => item === target && !ran(item) }).slice('# '.length)
    return items[0] === target ? shortened(text, MOST_OF.whole) : text
  }
  const kept = new Map<number, Item>()
  let room = MOST_READ - ROOM_FOR_REST
  /** Whether there was room for it. */
  const keep = (index: number, isNeeded = false) => {
    if (kept.has(index)) return true
    const item = itemAt(index)
    if (!item) return false
    const { length } = textOf([item])
    if (length > room && !isNeeded) return false
    kept.set(index, item)
    room -= length
    return true
  }
  keep(at, true)
  const asked = items.findLastIndex((item, index) => index <= at && item.content._tag === 'UserMessage' && !ran(item))
  for (const index of [asked, items.findLastIndex(isReply)]) keep(index)
  // What came of it first.
  let [after, before] = [at, at]
  for (let isMore = true; isMore; ) {
    const [hasAfter, hasBefore] = [keep(after + 1), keep(before - 1)]
    if (hasAfter) after++
    if (hasBefore) before--
    isMore = hasAfter || hasBefore
  }
  const inOrder = [...kept].sort(([one], [other]) => one - other)
  const told = inOrder.flatMap(([index, item], nth) =>
    index === (inOrder[nth - 1]?.[0] ?? -1) + 1 ? [item] : [GAP, item],
  )
  const nth = told.indexOf(target)
  const parts = [told.slice(0, nth), [target], told.slice(nth + 1)].map((part) => textOf(part).trim())
  const text = [`# ${title.replace(/\s+/g, ' ').trim()}`, ...parts.filter((part) => part !== '')].join('\n\n')
  return shortened(`${text}\n`, MOST_READ - ROOM_FOR_REST)
}
