import type { Item, ItemId } from '../../shared/domain.ts'

/** What came of a message until the files were put back as before it. Null when they weren't, or something was sent since. */
export const undoneAttempt = (items: ReadonlyArray<Item>, message: ItemId): ReadonlyArray<Item> | null => {
  const end = items.findLastIndex(
    ({ content }) => content._tag === 'UserMessage' || (content._tag === 'FilesRestored' && !content.thrownAway),
  )
  const undo = items[end]?.content
  if (undo?._tag !== 'FilesRestored' || undo.before === undefined) return null
  const from = items.findIndex(({ id }) => id === message)
  const undone = items.findIndex(({ id }) => id === undo.before)
  return undone >= 0 && undone <= from ? items.slice(from, end) : null
}

const MOST_WORDS = 40
/** Null when it wrote nothing. */
export const attemptIn = (answer: string) => {
  const words = answer
    .replace(/^\W*tried and undone\W+/i, '')
    .split(/\s+/)
    .filter((word) => word !== '')
  if (words.length === 0) return null
  return `Tried and undone: ${words.slice(0, MOST_WORDS).join(' ')}${words.length > MOST_WORDS ? '…' : ''}`
}
