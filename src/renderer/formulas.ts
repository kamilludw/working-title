import { PATH } from './spacedPaths.ts'

/** Before the code that `markFormulas` made, as an agent can also show how a formula is written. */
export const FORMULA = '\uE000'

/** The marks of the lists and quotes that a line is in. */
const PREFIX = /^[ \t]*(?:(?:>|[-*+]|\d+[.)])[ \t]+)*/
const CODE = /^(?:`{3,}(?=[^`]*$)|~{3,})/
/** Code and the addresses of links come first, as nothing in them is a formula. */
const IN_LINE = new RegExp(
  [/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/, PATH, /\]\((?:<[^>]*>|(?:\\.|[^\\\s)])*)/, /(?<!\\)\\\([^`]+?\\\)/]
    .map(({ source }) => source)
    .join('|'),
  'g',
)

/** What comes after the first closing mark in a line. */
const afterEnd = (text: string, mark: string) => (mark === '$$' ? /\$\$(.*)$/ : /(?<!\\)\\\](.*)$/).exec(text)?.[1]

/**
 * Markdown takes the backslashes of `\(…\)` and `\[…\]` away. Here those become code, whose text stays as it is, and so
 * do `$$` on lines of their own. Not `$x$`: that is nearly always a price or a variable.
 */
export const markFormulas = (text: string): string => {
  if (!/\\[([]|\$\$/.test(text)) return text
  const lines = text.split('\n')
  const marked: Array<string> = []
  /** The fence of the code that the line is in. */
  let code: string | null = null
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at] ?? ''
    const [prefix = ''] = (code === null ? PREFIX : /^[ \t>]*/).exec(line) ?? []
    const rest = line.slice(prefix.length)
    const [fence] = CODE.exec(rest) ?? []
    if (code !== null || fence !== undefined) {
      if (code === null) code = fence ?? null
      else if (fence?.startsWith(code) && rest.trim() === fence) code = null
      marked.push(line)
      continue
    }
    const [, mark, first = ''] = /^(\\\[|\$\$)(.*)$/.exec(rest) ?? []
    if (mark !== undefined) {
      let end = at
      let shown = first
      while (end < lines.length && afterEnd(shown, mark) === undefined && !CODE.test(shown.trimStart()))
        shown = lines[++end] ?? ''
      // A sentence can end with it. `Formula` draws the full stop too.
      const isWhole = /^[.,;:!?]?\s*$/.test(afterEnd(shown, mark) ?? 'none')
      // One that is still being written. With more in its line it can be something else.
      if (isWhole || (end === lines.length && first.trim() === '')) {
        const next = prefix.replace(/[^>\t]/g, ' ')
        const marks = new RegExp(`^(?:[ \\t]*>){0,${next.split('>').length - 1}}[ \\t]*`)
        // A line further to the left would end the list, and the code with it.
        const inside = lines
          .slice(at + 1, end + 1)
          .map((line) => (line.startsWith(next) ? line : next + line.replace(marks, '')))
        marked.push(`${prefix}\`\`\`${isWhole ? 'math' : ''}`, next + rest, ...inside)
        if (isWhole) marked.push(`${next}\`\`\``)
        at = end
        continue
      }
    }
    marked.push(line.replace(IN_LINE, (found) => (found.startsWith('\\(') ? `\`${FORMULA}${found}\`` : found)))
  }
  return marked.join('\n')
}

/** Where the capital letters, the small ones and the digits of a style begin. Script and Fraktur have gaps, their bold hasn't. */
const STYLES: Readonly<Record<string, readonly [number, number, number?]>> = {
  bold: [0x1d400, 0x1d41a, 0x1d7ce],
  'bold-italic': [0x1d468, 0x1d482],
  'double-struck': [0x1d538, 0x1d552, 0x1d7d8],
  script: [0x1d4d0, 0x1d4ea],
  fraktur: [0x1d56c, 0x1d586],
}
/** These were there before the others, and have other places. */
const OLDER: Readonly<Record<string, string>> = { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' }

/** The browser leaves out `mathvariant`, and a set ℝ would be a number R. */
export const lettersIn = (style: string, text: string) => {
  const [capital, small, digit] = STYLES[style] ?? []
  const moved = (letter: string, first: string, to: number | undefined) =>
    to === undefined ? letter : String.fromCodePoint(to + letter.charCodeAt(0) - first.charCodeAt(0))
  return text.replace(/[A-Za-z\d]/g, (letter) => {
    if (/\d/.test(letter)) return moved(letter, '0', digit)
    if (letter >= 'a') return moved(letter, 'a', small)
    return (style === 'double-struck' && OLDER[letter]) || moved(letter, 'A', capital)
  })
}
