import type { Item } from '../../shared/domain.ts'
import { fold } from '../../shared/search.ts'
import type { Heard } from '../Driver.ts'

/** How many conversations a search lists. */
export const MOST_FOUND = 20
/** Of each conversation, the newest. As much as is shown of one. */
const MOST_TEXT = 2_000_000

/** Something that was said, and the same as it is compared with the words. */
export interface Said {
  readonly text: string
  readonly plain: string
}
const plainly = (text: string) => fold(text.replace(/\s+/g, ' '))

/** What the user or the agent wrote. A `!` begins a command. */
const saidIn = ({ content }: Item): string | null => {
  switch (content._tag) {
    case 'UserMessage':
      return content.text.startsWith('!') ? null : content.text
    case 'AgentMessage':
    case 'Proposal':
      return content.text
    default:
      return null
  }
}
export const allSaid = (items: ReadonlyArray<Item>): ReadonlyArray<Said> => {
  const said: Array<Said> = []
  let room = MOST_TEXT
  for (const item of items.toReversed()) {
    const text = saidIn(item)
    if (text === null) continue
    if (text.length > room) break
    room -= text.length
    said.push({ text, plain: plainly(text) })
  }
  return said.reverse()
}

export const isNamed = (names: string, word: string) => plainly(names).includes(plainly(word))

/** Where a conversation has each of the words, its names included: what has most of them, the newest of those. */
export const hear = (said: ReadonlyArray<Said>, names: string, words: ReadonlyArray<string>): Heard | null => {
  if (words.length === 0) return null
  let best: Heard = { text: '', words: [] }
  const missing = new Set(words.filter((word) => !isNamed(names, word)))
  const wanted = words.map((word) => ({ word, plain: plainly(word) }))
  for (const { plain, text } of said) {
    const there = wanted.flatMap((it) => (plain.includes(it.plain) ? it.word : []))
    for (const word of there) missing.delete(word)
    if (there.length > 0 && there.length >= best.words.length) best = { text, words: there }
  }
  return missing.size === 0 ? best : null
}

/** The newest that has all of what was heard. Null when that isn't among the items. */
export const placeOfWords = (items: ReadonlyArray<Item>, words: ReadonlyArray<string>) => {
  const plain = words.map(plainly)
  const has = (item: Item) => {
    const text = plainly(saidIn(item) ?? '')
    return plain.every((word) => text.includes(word))
  }
  return plain.length === 0 ? null : (items.findLast(has)?.id ?? null)
}
