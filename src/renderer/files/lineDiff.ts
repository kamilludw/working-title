import { Change, type DiffConfig, diff } from '@codemirror/merge'

/** More different lines than this can't have a character each. */
const MOST = 0xd800
/** Enough for a thousand changes in ten thousand lines. */
const SCAN_LINES = 2_000
/**
 * What is different by whole lines, as numbers of lines from 0. Null when there are too many to compare. After
 * `timeout`, in milliseconds, what is found is coarser, not wrong.
 */
export const diffLines = (before: ReadonlyArray<string>, after: ReadonlyArray<string>, timeout: number) => {
  const known = new Set(before)
  const characters = new Map<string, string>()
  for (const line of after)
    if (known.has(line) && !characters.has(line)) characters.set(line, String.fromCharCode(characters.size))
  if (characters.size > MOST) return null
  /** The lines that both have. The others can't be the same as any, and many of them would take long to compare. */
  const sharedIn = (lines: ReadonlyArray<string>) => {
    const at: Array<number> = []
    let written = ''
    lines.forEach((line, number) => {
      const character = characters.get(line)
      if (character === undefined) return
      at.push(number)
      written += character
    })
    return { at, written }
  }
  const [a, b] = [sharedIn(before), sharedIn(after)]
  const changes: Array<Change> = []
  let [doneA, doneB] = [0, 0]
  const sameFrom = (lineA: number, lineB: number) => {
    if (lineA > doneA || lineB > doneB) changes.push(new Change(doneA, lineA, doneB, lineB))
    doneA = lineA + 1
    doneB = lineB + 1
  }
  let [nextA, nextB] = [0, 0]
  for (const { fromA, toA, toB } of diff(a.written, b.written, { scanLimit: SCAN_LINES, timeout })) {
    while (nextA < fromA) sameFrom(a.at[nextA++] ?? 0, b.at[nextB++] ?? 0)
    nextA = toA
    nextB = toB
  }
  while (nextA < a.at.length) sameFrom(a.at[nextA++] ?? 0, b.at[nextB++] ?? 0)
  sameFrom(before.length, after.length)
  return changes
}

/** Each with its line break. */
const linesOf = (text: string) => text.split(/(?<=\n)/)
/** Where each line starts, and the end. */
const startsOf = (lines: ReadonlyArray<string>) => {
  const starts = [0]
  let at = 0
  for (const line of lines) {
    at += line.length
    starts.push(at)
  }
  return starts
}

/**
 * For the views of a diff. By itself the library compares letter by letter, and gives up on a long text with a few
 * changes far from each other: then all of it counts as one. So lines first, and letters only where those differ.
 */
export const byLine = (effort: { readonly scanLimit: number; readonly timeout: number }): DiffConfig => ({
  override: (a, b) => {
    const end = performance.now() + effort.timeout
    const [before, after] = [linesOf(a), linesOf(b)]
    const hunks = diffLines(before, after, effort.timeout)
    if (hunks === null) return diff(a, b, effort)
    const [startsA, startsB] = [startsOf(before), startsOf(after)]
    return hunks.flatMap((hunk) => {
      const [fromA = 0, toA = 0] = [startsA[hunk.fromA], startsA[hunk.toA]]
      const [fromB = 0, toB = 0] = [startsB[hunk.fromB], startsB[hunk.toB]]
      const timeout = Math.floor(end - performance.now())
      // To the library, no time is no limit.
      if (timeout <= 0) return [new Change(fromA, toA, fromB, toB)]
      return diff(a.slice(fromA, toA), b.slice(fromB, toB), { ...effort, timeout }).map(
        (it) => new Change(it.fromA + fromA, it.toA + fromA, it.fromB + fromB, it.toB + fromB),
      )
    })
  },
})
