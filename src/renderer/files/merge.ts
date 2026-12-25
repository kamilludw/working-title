import type { Text } from '@codemirror/state'
import type { Change } from '../../shared/edits.ts'
import { diffLines } from '../../shared/lineDiff.ts'

/** In milliseconds. A file with little in common with what it was must not hold up the window. */
const TIMEOUT = 100

/** Lines of the old text, from 0 and without `to`, that others took the place of. */
interface Hunk {
  readonly from: number
  readonly to: number
  readonly lines: ReadonlyArray<string>
}

/** Null when there are too many lines to compare. */
const hunksIn = (old: Text, now: Text): ReadonlyArray<Hunk> | null => {
  const lines = now.toJSON()
  const changes = diffLines(old.toJSON(), lines, TIMEOUT)
  return (
    changes?.map(({ fromA, fromB, toA, toB }) => ({ from: fromA, to: toA, lines: lines.slice(fromB, toB) })) ?? null
  )
}

/** What to change in `mine` to have what `theirs` changed in `base` too. Null when both changed lines that touch. */
export const merge = (base: Text, mine: Text, theirs: Text): ReadonlyArray<Change> | null => {
  const [own, others] = [hunksIn(base, mine), hunksIn(base, theirs)]
  if (!own || !others) return null
  if (others.some((other) => own.some(({ from, to }) => from <= other.to && other.from <= to))) return null
  return others.map(({ from, lines, to }) => {
    const moved = own
      .filter((hunk) => hunk.to < from)
      .reduce((sum, hunk) => sum + hunk.lines.length - (hunk.to - hunk.from), 0)
    const [first, end] = [from + moved, to + moved]
    if (end < mine.lines)
      return {
        from: mine.line(first + 1).from,
        to: mine.line(end + 1).from,
        insert: lines.map((line) => `${line}\n`).join(''),
      }
    // The last line has no line break of its own, so the one before it goes or comes too.
    if (first > 0)
      return { from: mine.line(first).to, to: mine.length, insert: lines.map((line) => `\n${line}`).join('') }
    return { from: 0, to: mine.length, insert: lines.join('\n') }
  })
}
