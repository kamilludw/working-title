import type { SearchMatch } from './rpc/files.ts'
import type { Edit, Position } from './rpc/language.ts'

export interface Change {
  readonly from: number
  readonly to: number
  readonly insert: string
}

const MAX_TEXT = 300
/** How much of a long line is shown before what matters in it. */
const LEAD = 40

const startsOf = (text: string) => {
  const starts = [0]
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  return starts
}
const offsetIn = (text: string, starts: ReadonlyArray<number>, { character, line }: Position) => {
  const start = starts[line]
  if (start === undefined) return text.length
  return Math.min(start + character, (starts[line + 1] ?? text.length + 1) - 1)
}

/** `edits` as offsets in `text`, first to last. Null when two of them are about the same characters. */
export const toChanges = (text: string, edits: ReadonlyArray<Edit>): ReadonlyArray<Change> | null => {
  const starts = startsOf(text)
  const changes = edits
    .map(({ range, text: insert }) => ({
      from: offsetIn(text, starts, range.start),
      to: offsetIn(text, starts, range.end),
      insert,
    }))
    // Stable: what is inserted at one place stays in order.
    .sort((a, b) => a.from - b.from || a.to - b.to)
  return changes.some(({ from, to }, index) => to < from || from < (changes[index - 1]?.to ?? 0)) ? null : changes
}

export const applyChanges = (text: string, changes: ReadonlyArray<Change>) => {
  let [result, at] = ['', 0]
  for (const { from, insert, to } of changes) {
    result += text.slice(at, from) + insert
    at = to
  }
  return result + text.slice(at)
}

/** A line as a search shows it: without its indent, and of a long one the part around the first of `ranges`. */
export const matchIn = (
  path: string,
  line: number,
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>,
): SearchMatch => {
  const indent = text.length - text.trimStart().length
  const first = ranges[0]?.[0] ?? 0
  const from = first - indent > MAX_TEXT / 2 ? first - LEAD : Math.min(indent, first)
  const lead = from > indent ? '…' : ''
  const shown = lead + text.slice(from, from + MAX_TEXT)
  const shift = (at: number) => Math.min(at - from + lead.length, shown.length)
  return {
    path,
    line,
    text: shown,
    ranges: ranges.map(([a, b]) => [shift(a), shift(b)] as const).filter(([a, b]) => a < b),
  }
}

/** The lines of `text` with these parts in them, which are in order. A part of several lines counts for its first. */
export const linesWith = (
  path: string,
  text: string,
  parts: ReadonlyArray<{ readonly from: number; readonly to: number }>,
): ReadonlyArray<SearchMatch> => {
  const starts = startsOf(text)
  const byLine = new Map<number, Array<readonly [number, number]>>()
  let line = 0
  for (const { from, to } of parts) {
    while ((starts[line + 1] ?? Number.POSITIVE_INFINITY) <= from) line++
    const start = starts[line] ?? 0
    byLine.set(line, [...(byLine.get(line) ?? []), [from - start, to - start]])
  }
  return [...byLine].map(([line, ranges]) => {
    const all = text.slice(starts[line], (starts[line + 1] ?? text.length + 1) - 1).replace(/\r$/, '')
    return matchIn(path, line + 1, all, ranges)
  })
}

/** The lines that `changes` left behind. */
export const changedLines = (path: string, after: string, changes: ReadonlyArray<Change>) => {
  let moved = 0
  return linesWith(
    path,
    after,
    changes.map(({ from, insert, to }) => {
      const start = from + moved
      moved += insert.length - (to - from)
      return { from: start, to: start + insert.length }
    }),
  )
}

/** What parts of `text` are at these ranges, first to last. */
export const partsAt = (text: string, ranges: ReadonlyArray<Edit['range']>) => {
  const starts = startsOf(text)
  return ranges
    .map(({ end, start }) => ({ from: offsetIn(text, starts, start), to: offsetIn(text, starts, end) }))
    .sort((a, b) => a.from - b.from)
}
