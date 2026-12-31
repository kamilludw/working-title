interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
  data?: object
}
interface Span {
  readonly start: number
  readonly end: number
}

const LINES = new Set(['paragraph', 'heading', 'tableCell'])
const WORDS = 3
const CODE = 6

/** Not the inches of `5"`. */
const QUOTATION = /“[^“”\n]+”|(?<![\p{L}\p{N}])"[^"\n]+"/gu
/** What stands for a link, and for what is inside one, code or a quotation: no sentence ends there. */
const [LINK, INSIDE] = ['\0', '_']
/** Brackets still belong to it. After a quotation that ends with a full stop, so does a link. */
const END = /\n|[.!?]”\s+(?![\s\p{Ll}(\0])|[.!?][)\]]*\s+(?![\s\p{Ll}(])/gu

const longest = (texts: ReadonlyArray<string>) =>
  texts.reduce<string | null>((most, text) => (text.length > (most?.length ?? 0) ? text : most), null)

/** For Markdown: gives each link what its sentence quotes, for `addressAt`. */
export const markQuotes = () => (tree: MarkdownNode) => {
  const mark = (line: MarkdownNode) => {
    let text = ''
    // Each character stands where it does in `text`.
    let outline = ''
    const links: Array<Span & { readonly node: MarkdownNode }> = []
    const codes: Array<Span> = []
    const read = (node: MarkdownNode) => {
      const start = text.length
      const value = node.type === 'break' ? '\n' : (node.value ?? '')
      text += value
      outline += node.type === 'inlineCode' ? INSIDE.repeat(value.length) : value
      for (const child of node.children ?? []) read(child)
      if (node.type === 'inlineCode') codes.push({ start, end: text.length })
      if (node.type === 'link' || node.type === 'linkReference') links.push({ node, start, end: text.length })
    }
    read(line)
    if (links.length === 0) return
    const quotations = [...outline.matchAll(QUOTATION)].map((it) => ({ start: it.index, end: it.index + it[0].length }))
    outline = outline.replace(QUOTATION, (all) => `${INSIDE.repeat(all.length - 2)}${all.at(-2)}”`)
    const pieces: Array<string> = []
    let at = 0
    for (const { end, start } of links) {
      if (start === end) continue
      pieces.push(outline.slice(at, start), LINK, INSIDE.repeat(end - start - 1))
      at = end
    }
    outline = pieces.join('') + outline.slice(at)
    const ends = [...outline.matchAll(END)].map((it) => it.index + it[0].length)
    let start = 0
    for (const end of [...ends, Infinity]) {
      const from = start
      start = end
      const isHere = (it: Span) => it.start >= from && it.start < end
      const here = links.filter(isHere)
      if (here.length === 0) continue
      const textsOf = (spans: ReadonlyArray<Span>) => spans.filter(isHere).map((it) => text.slice(it.start, it.end))
      // The signs at its end may be the sentence's own.
      const quoted = textsOf(quotations).map((it) => it.slice(1, -1).replace(/^[\s…]+|[\s.,;:!?…]+$/g, ''))
      const quote =
        longest(quoted.filter((it) => it.split(/\s+/).length >= WORDS)) ??
        longest(textsOf(codes).filter(({ length }) => length >= CODE))
      if (quote === null) continue
      for (const { node } of here) node.data = { ...node.data, hProperties: { dataQuote: quote } }
    }
  }
  const visit = (node: MarkdownNode) => {
    if (LINES.has(node.type)) return mark(node)
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
}

/** Where a browser opens a page at these words, or at its top without them. Null for a link to a place in it. */
export const addressAt = (href: string, quote: string) =>
  /^https?:[^#]*$/i.test(href) ? `${href}#:~:text=${encodeURIComponent(quote).replaceAll('-', '%2D')}` : null
