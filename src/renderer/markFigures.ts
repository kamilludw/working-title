import { COMPANY, counts, encode, figuresIn, isRare } from './figures.ts'

interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
  data?: object
}
/** What stands on one line. */
const LINES = new Set(['paragraph', 'heading', 'tableRow'])
/** Of these a number would be part, or it says where they lead. */
const OTHER = new Set(['link', 'linkReference', 'image', 'imageReference', 'inlineCode', 'html', 'footnoteReference'])

/** So many others on either side say enough of the line. A paragraph can have thousands. */
const NEAREST = 10

const isYear = (written: string, unit: string) => unit === '' && /^20\d\d$/.test(written)

/** For Markdown: puts each number that may have a source in a `data`, with the others of its line or table row. */
export const markFigures = () => (tree: MarkdownNode) => {
  const mark = (line: MarkdownNode) => {
    let text = ''
    const texts: Array<{ readonly node: MarkdownNode; readonly start: number }> = []
    const read = (node: MarkdownNode) => {
      if (node.type === 'text') {
        texts.push({ node, start: text.length })
        text += node.value ?? ''
      } else if (node.type === 'break') text += '\n'
      // A letter, so that a number that touches it isn't one.
      else if (OTHER.has(node.type)) text += 'x'
      else for (const child of node.children ?? []) read(child)
      if (node.type === 'tableCell') text += ' '
    }
    read(line)
    const found = figuresIn(text).filter((it) => counts(it) && !isYear(it.written, it.unit))
    const lineOf = (at: number) => (line.type === 'tableRow' ? 0 : text.lastIndexOf('\n', at))
    const lines = Map.groupBy(found, ({ start }) => lineOf(start))
    const marked = [...lines.values()].flatMap((all) => {
      const distinct: Array<(typeof all)[number]> = []
      const places = new Map<string, number>()
      for (const figure of all) if (!places.has(figure.value)) places.set(figure.value, distinct.push(figure) - 1)
      return all.flatMap((figure) => {
        const at = places.get(figure.value) ?? 0
        const others = distinct
          .slice(Math.max(0, at - NEAREST), at + NEAREST + 1)
          .filter((it) => it.value !== figure.value)
        return isRare(figure) || others.length >= COMPANY ? [{ ...figure, others }] : []
      })
    })
    const pieces = new Map(
      texts.map(({ node, start }) => {
        const value = node.value ?? ''
        const parts: Array<MarkdownNode> = []
        let at = 0
        for (const figure of marked) {
          const [from, to] = [figure.start - start, figure.end - start]
          if (from < 0 || to > value.length) continue
          if (from > at) parts.push({ type: 'text', value: value.slice(at, from) })
          const properties = { value: encode(figure), dataOthers: figure.others.map(encode).join(' ') }
          parts.push({
            type: 'figure',
            data: { hName: 'data', hProperties: properties },
            children: [{ type: 'text', value: value.slice(from, to) }],
          })
          at = to
        }
        if (at < value.length) parts.push({ type: 'text', value: value.slice(at) })
        return [node, parts]
      }),
    )
    const place = (node: MarkdownNode) => {
      if (!node.children) return
      for (const child of node.children) place(child)
      node.children = node.children.flatMap((child) => pieces.get(child) ?? [child])
    }
    if (marked.length > 0) place(line)
  }
  const visit = (node: MarkdownNode) => {
    if (LINES.has(node.type)) mark(node)
    else for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
}
