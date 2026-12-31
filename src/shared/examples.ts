import type { ItemContent } from './domain.ts'

export type ExampleRow = Extract<ItemContent, { _tag: 'Examples' }>['rows'][number]

export const nowText = ({ now }: Pick<ExampleRow, 'now'>) => (typeof now === 'string' ? now : `fails: ${now.fails}`)

/** Those that tell something first. */
export const splitRows = (rows: ReadonlyArray<ExampleRow>) => ({
  changed: rows.filter(({ before, now }) => now !== before),
  same: rows.filter(({ before, now }) => now === before),
})

export const sameText = ({ changed, same }: ReturnType<typeof splitRows>) =>
  `Same on ${same.length} ${changed.length > 0 ? 'more' : same.length === 1 ? 'example' : 'examples'}`

/** A line for each. */
export const rowsText = (rows: ReadonlyArray<ExampleRow>) =>
  rows
    .map(
      (row) =>
        `- ${row.label}: ${row.now === row.before ? `${row.before}, as before` : `${row.before} → ${nowText(row)}`}`,
    )
    .join('\n')
