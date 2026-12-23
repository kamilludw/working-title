export const wordsIn = (query: string) => query.split(/\s+/).filter((word) => word !== '')

const LENGTH = 160
const BEFORE = 24

/** One line of `text` with the first of the words in it, close enough to the start to be seen. */
export const snippetOf = (text: string, words: ReadonlyArray<string>) => {
  const line = text.replace(/\s+/g, ' ').trim()
  const lower = line.toLowerCase()
  const found = words.map((word) => lower.indexOf(word.toLowerCase())).filter((at) => at >= 0)
  const first = found.length === 0 ? 0 : Math.min(...found)
  if (first <= BEFORE) return line.slice(0, LENGTH)
  const [wordStart, latest] = [line.indexOf(' ', first - BEFORE) + 1, first]
  // Not in the middle of a word, unless that is a long one.
  const start = wordStart > 0 && wordStart <= latest ? wordStart : latest
  return `…${line.slice(start, start + LENGTH)}`
}
