interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
  align?: ReadonlyArray<string | null> | null
  position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } }
}

/** Far more than anybody writes, and far less than what drawing can go through. */
const MAX_DEPTH = 100

/**
 * For Markdown: keeps a small text from becoming a huge page. What is nested too deep stays as it was written. A table
 * whose rows are nearly all empty isn't filled up with cells: 300 columns and 3,000 rows are only 7 KB.
 */
export const limitMarkdown = () => (tree: MarkdownNode, file: { readonly value: unknown }) => {
  const source = ({ position }: MarkdownNode) =>
    String(file.value).slice(position?.start.offset ?? 0, position?.end.offset ?? 0)
  const visit = (node: MarkdownNode, depth: number) => {
    if (!node.children) return
    if (depth === MAX_DEPTH) {
      node.children = node.children.map((child) => ({ type: 'text', value: source(child) }))
      return
    }
    if (node.align) {
      const written = node.children.reduce((sum, { children = [] }) => sum + children.length, 0)
      if (node.align.length * node.children.length > 4 * written) node.align = null
    }
    for (const child of node.children) visit(child, depth + 1)
  }
  visit(tree, 0)
}
