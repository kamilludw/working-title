import { diff } from '@codemirror/merge'
import type { Text } from '@codemirror/state'
import type { Change } from '../../shared/edits.ts'

/** A file with little in common with what it was must not hold up the window. What is found then is coarser, not wrong. */
const EFFORT = { scanLimit: 500, timeout: 100 }

/** Lines of the old text, from 0 and without `to`, that others took the place of. */
interface Hunk {
  readonly from: number
  readonly to: number
  readonly lines: ReadonlyArray<string>
}

/** More different lines than this can't have a character each. Those after it stand for half of another one. */
const MOST = 0xd800
/** Finds what is different by whole lines. Null when there are too many. */
const comparing = (old: Text) => {
  const characters = new Map<string, string>()
  const written = (lines: ReadonlyArray<string>) => {
    let all = ''
    for (const line of lines) {
      const known = characters.get(line) ?? String.fromCharCode(characters.size)
      characters.set(line, known)
      all += known
    }
    return all
  }
  const before = written(old.toJSON())
  return (now: Text): ReadonlyArray<Hunk> | null => {
    const lines = now.toJSON()
    const after = written(lines)
    if (characters.size > MOST) return null
    return diff(before, after, EFFORT).map(({ fromA, fromB, toA, toB }) => ({
      from: fromA,
      to: toA,
      lines: lines.slice(fromB, toB),
    }))
  }
}

/** What to change in `mine` to have what `theirs` changed in `base` too. Null when both changed lines that touch. */
export const merge = (base: Text, mine: Text, theirs: Text): ReadonlyArray<Change> | null => {
  const compare = comparing(base)
  const [own, others] = [compare(mine), compare(theirs)]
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
