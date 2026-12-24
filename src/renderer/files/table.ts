export interface Table {
  readonly header: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
}

/** What is between the cells of a CSV: Excel writes semicolons where a comma is for decimals. */
const separatorOf = (text: string) => {
  const [line = ''] = text.split('\n', 1)
  const count = (separator: string) => line.split(separator).length
  return count(';') > count(',') ? ';' : ','
}

/** The cells of a CSV or TSV file. Its first line is the header. */
export const readTable = (path: string, text: string): Table => {
  const separator = /\.tsv$/i.test(path) ? '\t' : separatorOf(text)
  const lines: Array<Array<string>> = []
  let line: Array<string> = []
  let at = 0
  while (at < text.length) {
    let cell = ''
    if (text[at] === '"') {
      // Two quotes in a row are one in the text.
      for (at++; at < text.length; at++) {
        const end = text.indexOf('"', at)
        cell += text.slice(at, end === -1 ? undefined : end)
        at = end === -1 ? text.length : end + 1
        if (text[at] !== '"') break
        cell += '"'
      }
    }
    const from = at
    while (at < text.length && text[at] !== separator && text[at] !== '\n') at++
    line.push(cell + text.slice(from, at).replace(/\r$/, ''))
    if (text[at] === separator) {
      at++
      if (at < text.length && text[at] !== '\n') continue
      line.push('')
    }
    if (text[at] === '\n') at++
    // An empty line is no row.
    if (line.length > 1 || line[0] !== '') lines.push(line)
    line = []
  }
  const [header = [], ...rows] = lines
  const width = rows.reduce((widest, { length }) => Math.max(widest, length), header.length)
  return { header: Array.from({ length: width }, (_, column) => header[column] ?? ''), rows }
}

export interface Order {
  readonly column: number
  readonly descending: boolean
}
/** The order after a click on a column: up, down, and then as in the file. */
export const nextOrder = (order: Order | null, column: number): Order | null => {
  if (order?.column !== column) return { column, descending: false }
  return order.descending ? null : { column, descending: true }
}

const byText = new Intl.Collator(undefined, { numeric: true })
/** `1,200.50` too. Null when it is no number. */
const numberIn = (cell: string) => {
  const plain = /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(cell.trim()) ? cell.replaceAll(',', '') : cell
  return plain.trim() === '' || Number.isNaN(Number(plain)) ? null : Number(plain)
}

/** The rows with `query` in one of their cells, in that order. Empty cells are always last. */
export const arrange = ({ rows }: Table, query: string, order: Order | null): Table['rows'] => {
  const wanted = query.trim().toLowerCase()
  const found = wanted === '' ? rows : rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(wanted)))
  if (order === null) return found
  const sign = order.descending ? -1 : 1
  return found
    .map((row) => {
      const cell = row[order.column] ?? ''
      return { row, cell, number: numberIn(cell) }
    })
    .sort((a, b) => {
      if (a.cell === '' || b.cell === '') return Number(a.cell === '') - Number(b.cell === '')
      if (a.number !== null && b.number !== null) return sign * (a.number - b.number)
      // Numbers before words.
      if (a.number !== null || b.number !== null) return sign * (Number(a.number === null) - Number(b.number === null))
      return sign * byText.compare(a.cell, b.cell)
    })
    .map(({ row }) => row)
}

/** Whether a column has numbers, more or less, so that they can stand under each other. */
export const isNumeric = ({ rows }: Table, column: number) => {
  const cells = rows.slice(0, 200).flatMap((row) => row[column] || [])
  return cells.length > 0 && cells.every((cell) => numberIn(cell) !== null)
}
