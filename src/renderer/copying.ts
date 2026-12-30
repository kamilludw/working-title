import { isField } from './selection.ts'

const TAGS = new Set(
  'a b blockquote br code dd del dl dt em h1 h2 h3 h4 h5 h6 hr i li ol p pre s strong sub sup table tbody td th thead tr ul'.split(
    ' ',
  ),
)
const IN_LINE = 'a, b, br, code, del, em, i, s, strong, sub, sup'
/** Pictures, with the line above a diagram, and what is typed into. */
const LEFT_OUT = 'svg, img, figcaption[data-repeated], select, textarea'

const isInLine = (part: Element | string) => (typeof part === 'string' ? part.trim() !== '' : part.matches(IN_LINE))
const isItem = (part: Node | string) => part instanceof HTMLLIElement

/** What is in the range of a node, with nothing of how the app draws it. */
const plainOf = (node: Node, range: Range): ReadonlyArray<Element | string> => {
  if (!range.intersectsNode(node)) return []
  if (node instanceof Text) {
    const text = node.data.slice(
      node === range.startContainer ? range.startOffset : 0,
      node === range.endContainer ? range.endOffset : undefined,
    )
    const { parentElement } = node
    if (
      parentElement?.closest('pre') ||
      !parentElement ||
      !getComputedStyle(parentElement).whiteSpace.startsWith('pre')
    )
      return [text]
    return text.split('\n').flatMap((line, at) => (at === 0 ? [line] : [document.createElement('br'), line]))
  }
  if (!(node instanceof Element) || node.matches(LEFT_OUT)) return []
  const { display, userSelect } = getComputedStyle(node)
  if (display === 'none' || userSelect === 'none') return []
  if (node.localName === 'math') return [node.querySelector('annotation')?.textContent ?? '']
  if (node instanceof HTMLInputElement) return node.type === 'checkbox' ? [node.checked ? '\u2611' : '\u2610'] : []

  const parts = [...node.childNodes].map((child) => plainOf(child, range))
  const inside = parts.flat()
  const isBlock = !display.startsWith('inline') && display !== 'contents'
  // Lines of a diff are lines only by style.
  if (isBlock && node.parentElement?.closest('pre')) return [...inside, '\n']
  if (!TAGS.has(node.localName) && !(isBlock && inside.some(isInLine))) return inside
  const plain = document.createElement(TAGS.has(node.localName) ? node.localName : 'div')
  plain.append(...inside)
  // The range only touches it. Of a row, an empty cell has to stay.
  if (plain.textContent === '' && !plain.matches('br, hr, td, th') && !plain.querySelector('br, hr')) return []
  if (node instanceof HTMLAnchorElement) plain.setAttribute('href', node.href)
  if (node instanceof HTMLOListElement) {
    const first = parts.findIndex((part) => part.some(isItem))
    const start = node.start + [...node.childNodes].slice(0, first).filter(isItem).length
    if (start !== 1) plain.setAttribute('start', String(start))
  }
  return [plain]
}

/** Part of a list, table or block of code stays one. A word from it is just the word, but still bold or a link. */
const plainIn = (range: Range): ReadonlyArray<Element | string> => {
  const common = range.commonAncestorContainer
  const element = common instanceof Element ? common : common.parentElement
  if (!element) return []
  const block = element.closest('pre')
  if (block && block !== common && !range.toString().includes('\n')) return [range.toString()]
  let whole = element.closest('math, pre')
  if (element.matches('table, thead, tbody, tr, ol, ul, dl')) whole ??= element.closest('table, ol, ul, dl')
  if (!whole) for (let at = element.closest(IN_LINE); at; at = at.parentElement?.closest(IN_LINE) ?? null) whole = at
  return whole ? plainOf(whole, range) : [...element.childNodes].flatMap((child) => plainOf(child, range))
}

/** Without the letters that only a formula's look has: a search for x doesn't find 𝑥. */
const TYPED = new CSSStyleSheet()
TYPED.replaceSync('mi { text-transform: none }')
export const textOf = (selection: Selection) => {
  document.adoptedStyleSheets.push(TYPED)
  const text = selection.toString()
  document.adoptedStyleSheets.pop()
  return text
}

// By itself the browser adds all that the app's styles say: light letters on black, in a dark one.
document.addEventListener('copy', (event) => {
  const selection = document.getSelection()
  if (event.defaultPrevented || !event.clipboardData || !selection || selection.isCollapsed) return
  if (isField(event.target)) return
  const copy = document.createElement('div')
  copy.append(...plainIn(selection.getRangeAt(0)))
  event.clipboardData.setData('text/plain', textOf(selection))
  event.clipboardData.setData('text/html', copy.innerHTML)
  event.preventDefault()
})
