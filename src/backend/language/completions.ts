import type { CompletionItem } from './protocol.ts'

/** More than anyone reads. The window asks again as the user types on. */
const MAX = 300

const matches = (query: string, text: string) => {
  let at = -1
  for (const letter of query) {
    at = text.indexOf(letter, at + 1)
    if (at < 0) return false
  }
  return true
}

/** Those that can still be meant by the end of `before`, the line up to the cursor, in the order of their servers. */
export const bestOf = <A extends { readonly item: CompletionItem }>(all: ReadonlyArray<A>, before: string) => {
  const word = (/[\p{L}\p{N}_$]*$/u.exec(before)?.[0] ?? '').toLowerCase()
  const keyOf = ({ item }: A) => item.sortText ?? item.label
  const best = all
    .filter(({ item }) => matches(word, (item.filterText ?? item.label).toLowerCase()))
    .map((one) => ({ one, starts: one.item.label.toLowerCase().startsWith(word), key: keyOf(one) }))
    .sort((a, b) => Number(b.starts) - Number(a.starts) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ one }) => one)
  return { best: best.slice(0, MAX), cut: best.length > MAX }
}
