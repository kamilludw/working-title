import { Change, type DiffConfig, diff } from '@codemirror/merge'

/** More different lines than this can't have a character each. */
const MOST = 0xd800
/** Enough for a thousand changes in ten thousand lines. */
const SCAN_LINES = 2_000
/**
 * What is different by whole lines, as numbers of lines from 0. Null when there are too many to compare. After
 * `timeout`, in milliseconds, what is found is coarser, not wrong. Lines with the same `keyOf` belong together, and are
 * a change of their own when they differ.
 */
export const diffLines = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  timeout: number,
  keyOf = (line: string) => line,
) => {
  const known = new Set(before.map(keyOf))
  const characters = new Map<string, string>()
  for (const line of after.map(keyOf))
    if (known.has(line) && !characters.has(line)) characters.set(line, String.fromCharCode(characters.size))
  if (characters.size > MOST) return null
  /** The lines that both have. The others can't be the same as any, and many of them would take long to compare. */
  const sharedIn = (lines: ReadonlyArray<string>) => {
    const at: Array<number> = []
    let written = ''
    lines.forEach((line, number) => {
      const character = characters.get(keyOf(line))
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
    if (before[lineA] !== after[lineB]) changes.push(new Change(lineA, lineA + 1, lineB, lineB + 1))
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
export const byLine = (
  effort: { readonly scanLimit: number; readonly timeout: number },
  keyOf?: (line: string) => string,
): DiffConfig => ({
  override: (a, b) => {
    const end = performance.now() + effort.timeout
    const [before, after] = [linesOf(a), linesOf(b)]
    const hunks = diffLines(before, after, effort.timeout, keyOf)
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

/** Lines around a change, as git shows them. */
const AROUND = 3
/** As git writes it. */
const NO_END = '\\ No newline at end of file'

/** How one text becomes the other, as git would show it. Empty when they are the same, null when there is too much to compare. */
export const patchOf = (before: string, after: string, timeout: number) => {
  const [old, now] = [before, after].map((text) => (text === '' ? [] : linesOf(text))) as [Array<string>, Array<string>]
  const changes = diffLines(old, now, timeout)
  if (changes === null) return null
  const hunks: Array<Array<Change>> = []
  for (const change of changes) {
    const last = hunks.at(-1)
    if (last && change.fromA - (last.at(-1)?.toA ?? 0) <= 2 * AROUND) last.push(change)
    else hunks.push([change])
  }
  const written = (mark: string, lines: ReadonlyArray<string>) =>
    lines.flatMap((line) => (line.endsWith('\n') ? [mark + line.slice(0, -1)] : [mark + line, NO_END]))
  /** Git counts from 1, but an empty part is where the line before it is. */
  const place = (from: number, to: number) => `${to > from ? from + 1 : from},${to - from}`
  return hunks
    .flatMap((hunk) => {
      const [first, last] = [hunk[0], hunk.at(-1)]
      if (!first || !last) return []
      const before = Math.min(AROUND, first.fromA)
      const [fromA, fromB] = [first.fromA - before, first.fromB - before]
      const after = Math.min(AROUND, old.length - last.toA)
      const [toA, toB] = [last.toA + after, last.toB + after]
      let at = fromA
      const body = hunk.flatMap((change) => {
        const same = old.slice(at, change.fromA)
        at = change.toA
        return [
          ...written(' ', same),
          ...written('-', old.slice(change.fromA, change.toA)),
          ...written('+', now.slice(change.fromB, change.toB)),
        ]
      })
      return [`@@ -${place(fromA, toA)} +${place(fromB, toB)} @@`, ...body, ...written(' ', old.slice(at, toA))]
    })
    .join('\n')
}
