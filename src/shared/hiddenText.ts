import { withoutUnseen } from './legible.ts'

const OPEN = '<!--'
const CLOSE = '-->'
/** Quotes and lists that a block of code can stand in, or how far in it is. */
const FENCE = /^((?:[ >]|(?:[-*+]|\d{1,9}[.)]) {1,4})*)(`{3,}(?=[^`]*$)|~{3,})(?!.*<!--)/
const MAYBE_FENCE = /^[\s>*+\-\d.)]*(?:```|~~~)/
/** Where code, a comment, HTML or the address of a link begins. */
const NEXT = /`+|<!--|<[a-z/?!]|\][(:[]/gi
/** What is in these is no Markdown, also after an empty line. */
const RAW = /^<(?:pre|script|style|textarea|[?!])/i

/**
 * The comments of HTML in Markdown go, as GitHub shows none, but those in code stay. Where it isn't certain that something
 * is code, it goes too: only a whole Markdown parser could tell, and what is left out is told.
 */
const withoutComments = (text: string) => {
  const last = text.lastIndexOf(CLOSE)
  let kept = ''
  let at = 0
  /** Of the block of code that this is in: what each line begins with, and what ends it. */
  let fence: { readonly inside: string; readonly end: RegExp } | null = null
  /** Whether backticks may mean something else: until the next empty line, or from here on. */
  let isUnsure = false
  let isLost = false
  let wasEmpty = true
  while (at < text.length) {
    const isStart = at === 0 || text[at - 1] === '\n'
    const newline = text.indexOf('\n', at)
    const end = newline === -1 ? text.length : newline + 1
    const line = text.slice(at, end).replace(/\n$/, '')
    const isEmpty = isStart && /^[ \t]*$/.test(line)
    const keepLine = () => {
      kept += text.slice(at, end)
      at = end
      wasEmpty = isEmpty
    }
    if (fence) {
      const isInside: boolean = line.startsWith(fence.inside) || (isEmpty && !fence.inside.includes('>'))
      const isOver: boolean = isInside && fence.end.test(line.slice(fence.inside.length))
      // It may have ended with the list or quote it is in, or not have been one.
      if (!isInside || (!isOver && MAYBE_FENCE.test(line))) isLost = true
      if (isLost || isOver) fence = null
      if (!isLost) {
        keepLine()
        continue
      }
    }
    if (isEmpty) {
      isUnsure = false
      keepLine()
      continue
    }
    if (isStart && !isLost && MAYBE_FENCE.test(line)) {
      const [, before = '', marks = ''] = FENCE.exec(line) ?? []
      const isPlain = /^[ >]*$/.test(before) && before.length < 4
      if (marks !== '' && !isUnsure && (isPlain || wasEmpty)) {
        fence = { inside: before.replace(/[^ >]/g, ' '), end: new RegExp(`^ {0,3}${marks}${marks[0]}*[ \\t]*$`) }
        keepLine()
        continue
      }
      isLost = true
    }
    let comment: { readonly begins: number; readonly isBlock: boolean } | null = null
    NEXT.lastIndex = at
    for (let found = NEXT.exec(text); found && found.index < end; found = NEXT.exec(text)) {
      const [it] = found
      const { index } = found
      if (it === OPEN) {
        const isBlock = isStart && /^[\s>*+\-\d.)]*$/.test(text.slice(at, index))
        // One that never ends is text, but not in HTML.
        if (index > last && !isBlock && !isUnsure && !isLost) continue
        comment = { begins: index, isBlock }
        break
      }
      if (!it.startsWith('`')) {
        isUnsure = true
        if (RAW.test(text.slice(index, index + 10))) isLost = true
        continue
      }
      const rest = text.slice(NEXT.lastIndex, end)
      const closing = text[index - 1] === '\\' ? null : new RegExp(`(?<!\`)${it}(?!\`)`).exec(rest)
      const inside = closing && rest.slice(0, closing.index)
      if (closing && inside !== null && !(inside.includes(OPEN) && (isUnsure || isLost || inside.includes('|'))))
        NEXT.lastIndex += closing.index + it.length
      else isUnsure = true
    }
    if (comment === null) {
      keepLine()
      continue
    }
    kept += text.slice(at, comment.begins)
    const close = text.indexOf(CLOSE, comment.begins + OPEN.length)
    at = close === -1 ? text.length : close + CLOSE.length
    // The rest of a line that begins with one is HTML too. Over several lines, it may not have been one.
    if (comment.isBlock || at > end) isUnsure = true
    wasEmpty = false
  }
  return kept
}

/** What somebody wrote on GitHub as it is seen there. It says when that isn't all. */
export const asShown = (body: string) => {
  const text = body.replace(/\r\n?/g, '\n').trim()
  const shown = withoutUnseen(withoutComments(text))
  return shown === text ? text : `${shown.trim()}\n\n(hidden text left out)`.trim()
}
