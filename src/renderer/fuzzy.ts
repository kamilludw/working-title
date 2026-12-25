/** For all of `query` as it stands: its letters have to be there in that order. */
export const inOrder = (query: string, text: string) => {
  const [wanted, given] = [query.toLowerCase().replaceAll(' ', ''), text.toLowerCase()]
  const at = given.indexOf(query.toLowerCase())
  if (at >= 0) return 1_000 - at - text.length / 100 + (at === 0 || /[^a-z0-9]/.test(given[at - 1] ?? '') ? 500 : 0)
  let [total, from, last] = [0, 0, -2]
  for (const letter of wanted) {
    const found = given.indexOf(letter, from)
    if (found < 0) return null
    total += (found === last + 1 ? 5 : 0) + (found === 0 || /[^a-z0-9]/.test(given[found - 1] ?? '') ? 3 : 0)
    last = found
    from = found + 1
  }
  return total - text.length / 100
}

/**
 * How well `text` answers `query`, or null when it doesn't: each word's letters have to be there in that order, the words
 * in any, though the order given counts for more. So do runs of letters and beginnings of words, and short texts.
 * `ofWord` is for a caller that knows better what one word is worth.
 */
export const score = (query: string, text: string, ofWord = (word: string) => inOrder(word, text)) => {
  const words = query.split(' ').filter(Boolean)
  if (words.length < 2) return ofWord(words[0] ?? '')
  let total = 0
  for (const word of words) {
    const points = ofWord(word)
    if (points === null) return null
    total += points
  }
  return total / words.length + (inOrder(query, text) ?? 0)
}

/** The best `limit` of `items`, best first. All of them in their own order without a query. */
export const best = <A>(items: ReadonlyArray<A>, query: string, textOf: (item: A) => string, limit: number) => {
  if (query.trim() === '') return items.slice(0, limit)
  return items
    .flatMap((item) => {
      const points = score(query.trim(), textOf(item))
      return points === null ? [] : [{ item, points }]
    })
    .sort((a, b) => b.points - a.points)
    .slice(0, limit)
    .map(({ item }) => item)
}
