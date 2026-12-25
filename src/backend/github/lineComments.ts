import type { LineComment } from '../../shared/pullRequest.ts'

/** As GitHub calls the file as it was, and as it is. */
type Side = 'LEFT' | 'RIGHT'
interface Lines {
  /** The start of git's name for the whole file on this side. */
  readonly file: string
  /** The number of the first line, counted from 1. */
  readonly first: number
  readonly lines: ReadonlyArray<string>
}
type Hunk = Readonly<Record<Side, Lines>>

/** A path as a diff has it, after `a/` or `b/`. Git puts odd ones in quotes, byte by byte. */
const pathIn = (line: string) => {
  const written = line.replace(/\t$/, '')
  if (!written.startsWith('"')) return written.slice(2)
  const bytes = Buffer.from(written.slice(1, -1)).toString('latin1')
  const named: Readonly<Record<string, string>> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
  const plain = bytes.replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (named[code] ?? code),
  )
  return Buffer.from(plain, 'latin1').toString().slice(2)
}

/** What GitHub has a place for comments at: by the path of each file, the lines that its diff shows. */
export const readPullRequestDiff = (diff: string): ReadonlyMap<string, ReadonlyArray<Hunk>> => {
  const files = new Map<string, Array<Hunk>>()
  const lines = diff.split('\n')
  let [ids, old]: [readonly [string, string], string] = [['', ''], '']
  let hunks: Array<Hunk> = []
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? ''
    const [, before, after] = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line) ?? []
    if (before !== undefined && after !== undefined) ids = [before, after]
    else if (line.startsWith('--- ')) old = line.slice(4)
    else if (line.startsWith('+++ ')) {
      hunks = []
      files.set(pathIn(line === '+++ /dev/null' ? old : line.slice(4)), hunks)
    }
    const counts = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!counts) continue
    const [, oldFirst, oldCount = '1', newFirst, newCount = '1'] = counts
    const [left, right]: [Array<string>, Array<string>] = [[], []]
    // By their number, as a line of code can look like the start of something else.
    while (left.length < Number(oldCount) || right.length < Number(newCount)) {
      const next = lines[++at]
      if (next === undefined) break
      const text = next.slice(1).replace(/\r$/, '')
      if (next.startsWith('\\')) continue
      if (!next.startsWith('+')) left.push(text)
      if (!next.startsWith('-')) right.push(text)
    }
    hunks.push({
      LEFT: { file: ids[0], first: Number(oldFirst), lines: left },
      RIGHT: { file: ids[1], first: Number(newFirst), lines: right },
    })
  }
  return files
}

/** A comment as GitHub wants it, null when the diff doesn't have those lines of that very file. */
export const threadFor = (
  diff: ReturnType<typeof readPullRequestDiff>,
  { file, line, path, quote, removed, text }: LineComment,
) => {
  const side: Side = removed ? 'LEFT' : 'RIGHT'
  const quoted = quote.split('\n')
  const isThere = (diff.get(path) ?? []).some((hunk) => {
    const { file: start, first, lines } = hunk[side]
    return (
      start !== '' &&
      file?.startsWith(start) &&
      quoted.every((one, at) => line >= first && lines[line - first + at] === one)
    )
  })
  if (!isThere) return null
  const last = line + quoted.length - 1
  return { path, side, line: last, body: text, ...(last > line && { startLine: line, startSide: side }) }
}
