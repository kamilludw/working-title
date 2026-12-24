import { splitAtTickets, ticketUrl } from '../shared/ticket.ts'

interface MarkdownNode {
  type: string
  value?: string
  url?: string
  children?: Array<MarkdownNode>
}

/** For Markdown: makes links of the tickets' keys in its text. Code isn't text, and a link can't hold another. */
export const linkTickets = (address: string) => (tree: MarkdownNode) => {
  const linked = (value: string) =>
    splitAtTickets(value).flatMap((part, at): ReadonlyArray<MarkdownNode> => {
      if (part === '') return []
      const url = at % 2 === 1 ? ticketUrl(address, part) : null
      const text = { type: 'text', value: part }
      return [url === null ? text : { type: 'link', url, children: [text] }]
    })
  const visit = (node: MarkdownNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    for (const child of node.children) visit(child)
    node.children = node.children.flatMap((child) => (child.type === 'text' ? linked(child.value ?? '') : [child]))
  }
  visit(tree)
}
