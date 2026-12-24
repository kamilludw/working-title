import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../Icon.tsx'
import { arrange, isNumeric, nextOrder, type Order, readTable, type Table } from './table.ts'

/** `h-6` is `HEIGHT`. */
const HEIGHT = 24
/** More rows than any window has room for. Only these are drawn. */
const DRAWN = Math.ceil(window.screen.height / HEIGHT) + 40

/** How wide each column is, in letters: fixed, or it would change with the rows in sight. */
const widthsOf = ({ header, rows }: Table) =>
  header.map((name, column) => {
    const cells = rows.slice(0, 1_000).map((row) => row[column]?.length ?? 0)
    return Math.min(40, Math.max(4, name.length + 2, ...cells)) + 3
  })

/** A CSV or TSV file as a table, to read. */
export const TableView = ({ path, text }: { readonly path: string; readonly text: string }) => {
  const table = useMemo(() => readTable(path, text), [path, text])
  const columns = useMemo(
    () => widthsOf(table).map((width, column) => ({ width, numeric: isNumeric(table, column) })),
    [table],
  )
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState<Order | null>(null)
  const wanted = useDeferredValue(query)
  const rows = useMemo(() => arrange(table, wanted, order), [table, wanted, order])
  const scroller = useRef<HTMLDivElement>(null)
  const [scrolledTo, setScrolledTo] = useState(0)
  /** The first row that is drawn. */
  const from = Math.max(0, Math.min(scrolledTo, rows.length - DRAWN))
  useLayoutEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
  }, [wanted, order])

  const count = (number: number) => number.toLocaleString('en')
  const all = `${count(table.rows.length)} ${table.rows.length === 1 ? 'row' : 'rows'}`
  const below = Math.max(0, rows.length - from - DRAWN)
  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-3 text-xs">
        <Icon name="search" className="text-muted" />
        <input
          type="text"
          aria-label="Filter rows"
          placeholder="Filter rows"
          className="min-w-0 flex-1 bg-transparent"
          style={{ outline: 'none' }}
          value={query}
          onChange={({ target }) => setQuery(target.value)}
          onKeyDown={({ key }) => key === 'Escape' && setQuery('')}
        />
        <span role="status" className="shrink-0 text-muted tabular-nums">
          {wanted.trim() === '' ? all : `${count(rows.length)} of ${all}`}
        </span>
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-auto text-xs"
        // In steps, or every bit of scrolling would draw everything again.
        onScroll={({ currentTarget }) =>
          setScrolledTo(Math.max(0, Math.floor(currentTarget.scrollTop / HEIGHT / 10) * 10 - 10))
        }
      >
        <table aria-rowcount={rows.length + 1} className="table-fixed border-separate border-spacing-0">
          <colgroup>
            {columns.map(({ width }, column) => (
              <col key={column} style={{ width: `${width}ch` }} />
            ))}
          </colgroup>
          <thead className="sticky top-0 z-10 bg-panel">
            <tr>
              {table.header.map((name, column) => {
                const sorted = order?.column === column ? (order.descending ? 'descending' : 'ascending') : undefined
                return (
                  <th key={column} aria-sort={sorted} className="h-7 border-r border-b border-line p-0 font-semibold">
                    <button
                      type="button"
                      title={name}
                      className={`flex size-full items-center gap-1 px-2 hover:bg-line ${columns[column]?.numeric ? 'flex-row-reverse' : ''}`}
                      onClick={() => setOrder(nextOrder(order, column))}
                    >
                      <span className="truncate">{name}</span>
                      {sorted && <Icon name={sorted === 'ascending' ? 'arrowUp' : 'arrowDown'} className="size-3!" />}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {from > 0 && <tr style={{ height: from * HEIGHT }} />}
            {rows.slice(from, from + DRAWN).map((row, offset) => (
              <tr key={from + offset} aria-rowindex={from + offset + 2} className="h-6 hover:bg-panel">
                {columns.map(({ numeric }, column) => (
                  <td
                    key={column}
                    title={row[column]}
                    className={`h-6 truncate border-r border-b border-line px-2 py-0 ${numeric ? 'text-right tabular-nums' : ''}`}
                  >
                    {row[column]}
                  </td>
                ))}
              </tr>
            ))}
            {below > 0 && <tr style={{ height: below * HEIGHT }} />}
          </tbody>
        </table>
        {rows.length === 0 && <p className="p-5 text-muted">{wanted.trim() === '' ? 'No rows' : 'Nothing found.'}</p>}
      </div>
    </>
  )
}
