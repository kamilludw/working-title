import { best } from './fuzzy.ts'

/**
 * What ⌘K lists for `query`, the best first. Then come worktrees, as git may take a while, and `late` commands: nothing
 * should move under the mark.
 */
export const paletteOrder = <A extends { readonly id: string }>(
  of: { readonly choices: ReadonlyArray<A>; readonly late: ReadonlySet<string>; readonly places: ReadonlyArray<A> },
  query: string,
  textOf: (item: A) => string,
) => [
  ...best(
    of.choices.filter(({ id }) => !of.late.has(id)),
    query,
    textOf,
    50,
  ),
  ...(query.trim() === '' ? [] : best(of.places, query, textOf, 50)),
  ...best(
    of.choices.filter(({ id }) => of.late.has(id)),
    query,
    textOf,
    50,
  ),
]
