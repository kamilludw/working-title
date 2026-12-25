/** What the user wrote, taken apart. `shown` is how much of the code is in sight. */
export type Part =
  | { readonly _tag: 'Text'; readonly text: string }
  | { readonly _tag: 'Code'; readonly language: string; readonly code: string; readonly shown: string }

const fenceIn = (line: string | undefined) => /^ {0,3}(`{3,})([^`]*)$/.exec(line ?? '')

/** Only blocks of code are told apart. Everything else in it stays as it was typed. */
export const partsOf = (text: string): ReadonlyArray<Part> => {
  const lines = text.split('\n')
  const parts: Array<Part> = []
  let from = 0
  const addText = (to: number) => {
    const text = lines.slice(from, to).join('\n').replace(/^\n+/, '').trimEnd()
    if (text !== '') parts.push({ _tag: 'Text', text })
  }
  for (let at = 0; at < lines.length; at++) {
    const [, fence, info = ''] = fenceIn(lines[at]) ?? []
    if (fence === undefined) continue
    const end = lines.findIndex((line, other) => {
      const [, closing = '', after = ''] = (other > at && fenceIn(line)) || []
      return closing.length >= fence.length && after.trim() === ''
    })
    if (end < 0) continue
    addText(at)
    const code = lines.slice(at + 1, end).join('\n')
    parts.push({ _tag: 'Code', language: info.trim().split(/\s/, 1)[0] ?? '', code, shown: code })
    from = end + 1
    at = end
  }
  if (from === 0) return [{ _tag: 'Text', text }]
  addText(lines.length)
  return parts
}

/** What is left in sight of a long message, and how long it has to be for that: folding a line or two isn't worth it. */
const START = { lines: 15, length: 1_500 }
const LONG = { lines: 20, length: 2_000 }

const linesIn = (text: string) => text.split('\n').length
const wordsOf = (text: string, length: number) =>
  text.length <= length ? text : text.slice(0, length).replace(/(?<=\s)\S+$/, '')

/** The first parts of a long message. Null for one that isn't long. */
export const startOf = (parts: ReadonlyArray<Part>): ReadonlyArray<Part> | null => {
  const texts = parts.map((part) => (part._tag === 'Text' ? part.text : part.code))
  const total = (of: (text: string) => number) => texts.reduce((sum, text) => sum + of(text), 0)
  if (total(linesIn) <= LONG.lines && total(({ length }) => length) <= LONG.length) return null
  let { length, lines } = START
  return parts.flatMap((part, at) => {
    if (lines <= 0 || length <= 0) return []
    const whole = texts[at] ?? ''
    const start = wordsOf(whole.split('\n', lines).join('\n'), length)
    // What comes after a part that is cut isn't its start.
    lines = start === whole ? lines - linesIn(start) : 0
    length -= start.length
    return [part._tag === 'Text' ? { ...part, text: start } : { ...part, shown: start }]
  })
}
