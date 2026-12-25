/**
 * The words of a search. What stands between quotation marks is one, with its spaces. A mark without its partner is a
 * letter like any other.
 */
export const wordsIn = (query: string): ReadonlyArray<string> =>
  [...query.normalize('NFC').matchAll(/"([^"]*[^\s"][^"]*)"|“([^”]*[^\s”][^”]*)”|\S+/g)].map(
    ([all, plain, curly]) => plain ?? curly ?? all,
  )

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
/** Where the words are in a text on one line, in its order. Of those that overlap, only the first. */
export const placesOf = (line: string, words: ReadonlyArray<string>): ReadonlyArray<Place> => {
  const { letters, placeOf } = folded(line)
  const places = words.flatMap((word) => {
    const wanted = fold(word).replace(/\s+/g, ' ')
    const found: Array<Place> = []
    for (let at = letters.indexOf(wanted); at >= 0; at = letters.indexOf(wanted, at + wanted.length))
      found.push({ start: placeOf(at), end: placeOf(at + wanted.length) })
    return found
  })
  let end = 0
  return places
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((place) => {
      const isFree = place.start >= end
      if (isFree) end = place.end
      return isFree
    })
}

const LENGTH = 160
const BEFORE = 24

/** One line of `text` with the first of the words in it, close enough to the start to be seen. */
export const snippetOf = (text: string, words: ReadonlyArray<string>) => {
  const line = text.replace(/\s+/g, ' ').trim()
  const first = placesOf(line, words)[0]?.start ?? 0
  if (first <= BEFORE) return line.slice(0, LENGTH)
  const [wordStart, latest] = [line.indexOf(' ', first - BEFORE) + 1, first]
  // Not in the middle of a word, unless that is a long one.
  const start = wordStart > 0 && wordStart <= latest ? wordStart : latest
  return `…${line.slice(start, start + LENGTH)}`
}
