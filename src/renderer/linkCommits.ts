import { splitAtHashes } from '../shared/commitHash.ts'
import type { NamedCommit } from '../shared/rpc/history.ts'

interface MarkdownNode {
  type: string
  value?: string
  url?: string
  children?: Array<MarkdownNode>
  data?: object
}

/** For Markdown: makes links of the hashes of these commits, in its text and where code in a line is nothing else. */
export const linkCommits = (commits: ReadonlyArray<NamedCommit>) => (tree: MarkdownNode) => {
  const linked = (node: MarkdownNode) => {
    const parts = splitAtHashes(node.value ?? '')
    const isCode = node.type === 'inlineCode'
    if (parts.length === 1 || (isCode && parts.join('') !== parts[1])) return [node]
    return parts.flatMap((part, at): ReadonlyArray<MarkdownNode> => {
      if (part === '') return []
      const found = at % 2 === 1 && commits.find(({ commit }) => commit.startsWith(part))
      const child = { type: node.type, value: part }
      if (!found) return [child]
      return [{ type: 'link', url: '', data: { hProperties: { dataCommit: found.commit } }, children: [child] }]
    })
  }
  const visit = (node: MarkdownNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    for (const child of node.children) visit(child)
    node.children = node.children.flatMap((child) =>
      child.type === 'text' || child.type === 'inlineCode' ? linked(child) : [child],
    )
  }
  visit(tree)
}
