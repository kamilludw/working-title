interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
}

/** For Markdown: lines stay lines, as whoever wrote them saw them. In lists they are left alone. */
export const keepLines = () => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode) => {
    if (!node.children || node.type === 'list') return
    for (const child of node.children) visit(child)
    node.children = node.children.flatMap((child) =>
      child.type === 'text'
        ? (child.value ?? '')
            .split(/[ \t]*\n/)
            .flatMap((value, at) => [
              ...(at > 0 ? [{ type: 'break' }] : []),
              ...(value ? [{ type: 'text', value }] : []),
            ])
        : [child],
    )
  }
  visit(tree)
}
