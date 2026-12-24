import type { Replaceable, SearchOptions } from './rpc/files.ts'

/** How much is shown around a match. */
const LEAD = 40
const REST = 200

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** Finds what the search finds. Throws a `SyntaxError` for an expression that only git understands. */
export const matcherFor = (query: string, { matchCase, regex, wholeWord }: SearchOptions) => {
  const wanted = regex ? query : escaped(query)
  const source = wholeWord ? `(?<![A-Za-z0-9_])(?:${wanted})(?![A-Za-z0-9_])` : wanted
  // With `u`, an escape that JavaScript doesn't know is an error, and not just that letter.
  return new RegExp(source, matchCase ? 'gu' : 'giu')
}

/** More than anybody looks through, or a window can show. */
export const MAX_MATCHES = 2_000

/** What can be replaced in a text, first to last, up to `MAX_MATCHES`. `only`: the lines to look at, from 1. */
export const replaceableIn = (
  text: string,
  matcher: RegExp,
  only: ReadonlySet<number> | null,
): ReadonlyArray<Replaceable> => {
  const found: Array<Replaceable> = []
  let start = 0
  for (const [index, whole] of text.split('\n').entries()) {
    const line = whole.replace(/\r$/, '')
    const matches = only === null || only.has(index + 1) ? line.matchAll(matcher) : []
    for (const match of matches) {
      const [old, ...groups] = match
      if (old === '') continue
      if (found.length === MAX_MATCHES) return found
      const end = match.index + old.length
      const before = line.slice(0, match.index).trimStart()
      found.push({
        line: index + 1,
        from: start + match.index,
        old,
        groups: groups.map((group) => group ?? ''),
        before: before.length > LEAD ? `…${before.slice(-LEAD)}` : before,
        after: line.slice(end, end + REST),
      })
    }
    start += whole.length + 1
  }
  return found
}

/** What comes in place of a match. In a regular expression's, `$1` is its first group and `$&` all of it. */
export const replacementFor = ({ groups, old }: Pick<Replaceable, 'groups' | 'old'>, typed: string, regex: boolean) =>
  regex
    ? typed.replace(/\$(?:([$&])|(\d\d?))/g, (all, sign: string | undefined, digits = '') => {
        if (sign !== undefined) return sign === '$' ? '$' : old
        // `$12` without a twelfth group is the first one and a 2.
        const known = [digits, digits.slice(0, 1)].find((number) => Number(number) in [old, ...groups] && +number > 0)
        return known === undefined ? all : `${groups[Number(known) - 1]}${digits.slice(known.length)}`
      })
    : typed

/** What takes `changes`, which are in order, back again. `olds` has what each of them replaced. */
export const inverseOf = (changes: ReadonlyArray<{ from: number; insert: string }>, olds: ReadonlyArray<string>) => {
  let moved = 0
  return changes.map(({ from, insert }, index) => {
    const old = olds[index] ?? ''
    const start = from + moved
    moved += insert.length - old.length
    return { from: start, to: start + insert.length, insert: old }
  })
}
