interface MarkdownNode {
  readonly type: string
  readonly identifier?: string
  readonly url?: string
  children?: Array<MarkdownNode>
  readonly position?:
    | {
        readonly start: { readonly offset?: number | undefined }
        readonly end: { readonly offset?: number | undefined }
      }
    | undefined
}

/**
 * For Markdown: `[Error]: no such file` says where links called “Error” go, and isn't shown. When no link is called so,
 * it was meant as text. `[//]: # (…)` is how one hides a comment.
 */
export function loneDefinitions(this: { readonly parse: (text: string) => MarkdownNode }) {
  return (tree: MarkdownNode, file: { readonly value: unknown }) => {
    const used = new Set<string>()
    const collect = ({ children = [], identifier, type }: MarkdownNode) => {
      if (type.endsWith('Reference')) used.add(`${identifier}`)
      for (const child of children) collect(child)
    }
    const isLone = ({ identifier, type, url }: MarkdownNode) =>
      /definition$/i.test(type) && !used.has(`${identifier}`) && url !== '#'
    const show = (node: MarkdownNode) => {
      if (!node.children) return
      node.children = node.children.flatMap((child, at, all) => {
        if (!isLone(child)) {
          show(child)
          return [child]
        }
        // Lines that follow each other stay together.
        if (at > 0 && isLone(all[at - 1] as MarkdownNode)) return []
        const end = all.findIndex((other, index) => index > at && !isLone(other))
        const lines = all
          .slice(at, end < 0 ? undefined : end)
          .map(({ position }) => String(file.value).slice(position?.start.offset, position?.end.offset))
        return this.parse(lines.map((line) => `\\${line}`).join('\n')).children ?? []
      })
    }
    collect(tree)
    show(tree)
  }
}
