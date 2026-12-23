/**
 * How well `text` answers `query`, or null when it doesn't: the letters have to be there in that order. Runs of letters
 * and beginnings of words count for more, and short texts for more than long ones.
 */
export const score = (query: string, text: string) => {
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
