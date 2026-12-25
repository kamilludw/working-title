interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
  align?: ReadonlyArray<string | null> | null
  position?:
    | {
        readonly start: { readonly offset?: number | undefined }
        readonly end: { readonly offset?: number | undefined }
      }
    | undefined
}

const CODE = /(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)/g
const escaped = (row: string) => row.replace(CODE, (code) => code.replace(/(?<!\\)\|/g, '\\|'))

/**
 * For Markdown: a table drops the cells that a row has beyond the header's. Agents write `string | null` in them, so in
 * such a row a `|` in code is text, and what is still too much goes into its last cell.
 */
export function wholeRows(this: { readonly parse: (text: string) => MarkdownNode }) {
  return (tree: MarkdownNode, file: { readonly value: unknown }) => {
    const source = ({ position }: MarkdownNode) =>
      String(file.value).slice(position?.start.offset ?? 0, position?.end.offset ?? 0)
    const tables: Array<MarkdownNode> = []
    /** Without them, a link or footnote that needs one is only text. */
    const definitions: Array<string> = []
    const mend = (table: MarkdownNode, columns: number) => {
      const isLong = ({ children = [] }: MarkdownNode) => children.length > columns
      const long = table.children?.filter(isLong) ?? []
      if (long.length === 0) return
      const head = `${'| '.repeat(columns)}|\n${'|-'.repeat(columns)}|\n`
      const rowsAgain = head + long.map((row) => escaped(source(row))).join('\n')
      const [again] = this.parse([rowsAgain, ...definitions].join('\n\n')).children ?? []
      const mended = again?.children?.slice(1) ?? []
      // Outside its place a row could be something else.
      const rows = mended.length === long.length ? mended : long
      for (const { children = [] } of rows)
        for (const { children: more = [] } of children.splice(columns))
          if (more.length > 0) children.at(-1)?.children?.push({ type: 'text', value: ' | ' }, ...more)
      table.children = table.children?.map((row) => (isLong(row) ? (rows.shift() ?? row) : row)) ?? []
    }
    const visit = (node: MarkdownNode) => {
      for (const child of node.children ?? []) visit(child)
      if (node.align) tables.push(node)
      if (/definition$/i.test(node.type)) definitions.push(source(node))
    }
    visit(tree)
    for (const table of tables) mend(table, table.align?.length ?? 0)
  }
}
