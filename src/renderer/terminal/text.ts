/** A path in some output, and the line it names, if any. `at` and `length` cover both. */
export interface PathMatch {
  readonly path: string
  readonly line: number | undefined
  readonly at: number
  readonly length: number
}

/**
 * `path:12`, `path:12:5`, `path(12)`, `path(12,5)`, `path line 12`, `path on line 12` and Python's
 * `File "path", line 12`. Nothing within a web address. Round brackets only around a whole folder, as in `app/(shop)`:
 * stack traces have them around paths.
 */
const PATH =
  /\bFile "([^"\n]+)", line (\d+)|(?<![\w/:.@~-])(?:file:\/\/(?=\/))?((?:~?\/)?(?:(?:[\w.@+$[\]-]+|\([\w.@+$[\]-]+\))\/)*[\w.@+$[\]-]*[\w\]])(?::(\d+)(?::\d+)?|\((\d+)(?:,\d+)?\)|,? (?:on )?line (\d+)\b)?/g

/** What could be a path: a word needs a slash or a line for that. */
export const pathsIn = (text: string): ReadonlyArray<PathMatch> =>
  [...text.matchAll(PATH)].flatMap((match) => {
    const [all, quoted, quotedLine, path = quoted ?? '', ...others] = match
    const lines = [quotedLine, ...others]
    const line = lines.find((number) => number !== undefined)
    if (line === undefined && !path.includes('/')) return []
    return [{ path, line: line === undefined ? undefined : Number(line), at: match.index, length: all.length }]
  })

/** A row of the screen. One that `continues` was wrapped: it goes on with the line before it. */
export interface Row {
  readonly text: string
  readonly continues: boolean
}
interface Position {
  readonly row: number
  /** In the text of that row. */
  readonly at: number
}
/** Where `query` is, the oldest first. The case doesn't matter. */
export const placesIn = (rows: ReadonlyArray<Row>, query: string) => {
  const places: Array<{ readonly start: Position; readonly end: Position }> = []
  if (query.trim() === '') return places
  const wanted = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'giu')
  let first = 0
  while (first < rows.length) {
    const starts: Array<number> = []
    let text = ''
    do {
      starts.push(text.length)
      text += rows[first + starts.length - 1]?.text ?? ''
    } while (rows[first + starts.length]?.continues)
    // Only goes on: a file without line breaks can be thousands of rows, with a match in each.
    let nth = 0
    const positionOf = (at: number): Position => {
      while ((starts[nth + 1] ?? Number.POSITIVE_INFINITY) <= at) nth++
      return { row: first + nth, at: at - (starts[nth] ?? 0) }
    }
    for (const { 0: found, index } of text.matchAll(wanted))
      places.push({ start: positionOf(index), end: positionOf(index + found.length) })
    first += starts.length
  }
  return places
}
