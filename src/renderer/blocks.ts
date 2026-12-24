/** What starts a new block at the left edge after a blank line, whatever was before: no list, quote or table goes on. */
const START = /^(?:\p{L}|\*\*|[`~#])/u
/** Before the marks of a code block, there can be those of the lists and quotes that it is in. */
const MARKS = /^[ \t>*+\-\d.)]*(?:`{3,}[^`]*$|~{3})/
const OPENING = /^( {0,3})(`{3,}|~{3,})/
const CLOSING = /^( *)(`{3,}|~{3,})\s*$/
/** Some HTML goes on after a blank line. */
const HTML = /^[ \t>*+\-\d.)]*<[a-z!?/]/i
/** What `[x]: https://…` says counts in the whole text, and so do footnotes. */
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\.|[^\]\\])+\]:/m

/**
 * Markdown in parts that give the same one by one as together, so that of a text that grows only the last part is
 * parsed again. It stops cutting where that isn't sure.
 */
export const blocksOf = (text: string): ReadonlyArray<string> => {
  if (DEFINITION.test(text)) return [text]
  const blocks: Array<string> = []
  let start = 0
  let at = 0
  let isAfterBlank = false
  /** The code block that the line is in. */
  let code: { readonly indent: string; readonly mark: string } | null = null
  for (const line of text.split('\n')) {
    const isBlank = line.trim() === ''
    if (code && !isBlank) {
      // Its list may have ended here, and the block with it.
      if (!line.startsWith(code.indent)) break
      const [, indent = '', mark = ''] = CLOSING.exec(line) ?? []
      if (mark.startsWith(code.mark)) {
        if (indent.length <= 3) code = null
        // Depends on the list that it is in.
        else if (code.indent !== '') break
      }
    } else if (!isBlank) {
      if (HTML.test(line)) break
      if (isAfterBlank && START.test(line)) {
        blocks.push(text.slice(start, at))
        start = at
      }
      if (MARKS.test(line)) {
        const [, indent, mark] = OPENING.exec(line) ?? []
        if (indent === undefined || mark === undefined) break
        code = { indent, mark }
      }
    }
    isAfterBlank = isBlank
    at += line.length + 1
  }
  return [...blocks, text.slice(start)]
}
