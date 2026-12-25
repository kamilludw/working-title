interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
}

/** For Markdown: a `<br>` breaks the line. It is the only way to do so in a table. */
export const lineBreaks = () => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode) => {
    for (const [at, child] of (node.children ?? []).entries()) {
      visit(child)
      // One on its own between paragraphs has no line to break.
      if (node === tree || child.type !== 'html' || !/^<br\s*\/?>$/i.test(child.value ?? '')) continue
      node.children?.splice(at, 1, { type: 'break' })
      const next = node.children?.[at + 1]
      // Or `keepLines` makes another.
      if (next?.type === 'text') next.value = (next.value ?? '').replace(/^[ \t]*\n/, '')
    }
  }
  visit(tree)
}
