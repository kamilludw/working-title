/**
 * The words of a search. What stands between quotation marks is one, with its spaces. A mark without its partner is a
 * letter like any other. Nothing of what is only accents: the index has none.
 */
export const wordsIn = (query: string): ReadonlyArray<string> =>
  [...query.normalize('NFC').matchAll(/"([^"]*[^\s"][^"]*)"|“([^”]*[^\s”][^”]*)”|\S+/g)]
    .map(([all, plain, curly]) => plain ?? curly ?? all)
    .filter((word) => fold(word).trim() !== '')

/** Whether the index knows it: that is made of runs of three letters. */
export const isLong = (word: string) => [...word].length >= 3

/** Without capitals and accents, as the index has it. */
export const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()

/** `text` as `fold` makes it, and where each of its letters was. */
const folded = (text: string) => {
  const letters = fold(text)
  if (letters.length === text.length) return { letters, placeOf: (at: number) => at }
  const places: Array<number> = []
  let [at, all] = [0, '']
  for (const letter of text) {
    const plain = fold(letter)
    all += plain
    for (let nth = 0; nth < plain.length; nth++) places.push(at)
    at += letter.length
  }
  return { letters: all, placeOf: (nth: number) => places[nth] ?? text.length }
}

export interface Place {
  readonly start: number
  readonly end: number
}
/** Everywhere that one of the words is in a text on one line, in its order. */
const matchesIn = (line: string, words: ReadonlyArray<string>): ReadonlyArray<Place & { readonly word: string }> => {
  const { letters, placeOf } = folded(line)
  return words
    .flatMap((word) => {
      const wanted = fold(word).replace(/\s+/g, ' ')
      const found: Array<Place & { readonly word: string }> = []
      for (let at = letters.indexOf(wanted); at >= 0; at = letters.indexOf(wanted, at + wanted.length))
        found.push({ start: placeOf(at), end: placeOf(at + wanted.length), word })
      return found
    })
    .sort((a, b) => a.start - b.start || b.end - a.end)
}
/** Where to mark the words. Of those that overlap, only the first. */
export const placesOf = (line: string, words: ReadonlyArray<string>): ReadonlyArray<Place> => {
  let end = 0
  return matchesIn(line, words).filter((place) => {
    const isFree = place.start >= end
    if (isFree) end = place.end
    return isFree
  })
}

const LENGTH = 160
const BEFORE = 24

/** Where most of the words are close together. With as many, where the longest is: that one says the most. */
const bestStart = (line: string, words: ReadonlyArray<string>) => {
  const matches = matchesIn(line, words)
  let best = { start: 0, count: 0, longest: 0 }
  for (const [nth, { start }] of matches.entries()) {
    const near = new Set<string>()
    for (let at = nth; at < matches.length; at++) {
      const match = matches[at]
      if (!match || match.start >= start + LENGTH - BEFORE) break
      if (match.end <= start + LENGTH - BEFORE) near.add(match.word)
    }
    const longest = Math.max(0, ...[...near].map((word) => word.length))
    if (near.size > best.count || (near.size === best.count && longest > best.longest))
      best = { start, count: near.size, longest }
  }
  return best.start
}

/** One line of `text` with the words in it, close enough to the start to be seen. */
export const snippetOf = (text: string, words: ReadonlyArray<string>) => {
  const line = text.replace(/\s+/g, ' ').trim()
  const first = bestStart(line, words)
  if (first <= BEFORE) return line.slice(0, LENGTH)
  const [wordStart, latest] = [line.indexOf(' ', first - BEFORE) + 1, first]
  // Not in the middle of a word, unless that is a long one.
  const start = wordStart > 0 && wordStart <= latest ? wordStart : latest
  return `…${line.slice(start, start + LENGTH)}`
}
