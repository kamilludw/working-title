const MARKDOWN = /^ {0,3}`{3,}[ \t]*(?:md|markdown)\b/im
const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/

/**
 * An agent often puts Markdown that has blocks of code in it between fences no longer than theirs, and so the first of
 * those ends it. Makes the outer ones longer. A block in it without a language can't be told from its end.
 */
export const widenFences = (text: string): string => {
  if (!MARKDOWN.test(text)) return text
  const lines = text.split('\n')
  let outer: { readonly at: number; readonly mark: string; readonly isMarkdown: boolean } | null = null
  let inner: string | null = null
  /** The longest in the outer one, once a block was in it. */
  let longest = ''
  for (const [at, line] of lines.entries()) {
    const [, mark, language = ''] = FENCE.exec(line) ?? []
    if (mark === undefined) continue
    if (!outer) {
      outer = { at, mark, isMarkdown: /^`+(?:md|markdown)$/i.test(mark + language) }
      longest = ''
    } else if (mark.startsWith(outer.mark)) {
      const isEnd = language === ''
      if (inner !== null || (!isEnd && outer.isMarkdown)) {
        if (mark.length > longest.length) longest = mark
        if (inner === null) inner = mark
        else if (isEnd && mark.startsWith(inner)) inner = null
      } else if (isEnd) {
        if (longest !== '')
          for (const end of [outer.at, at]) lines[end] = (lines[end] ?? '').replace(/`+/, `${longest}\``)
        outer = null
      }
    }
  }
  return lines.join('\n')
}
