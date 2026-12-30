import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { FORMULA } from './formulas.ts'
import { hasLongParagraph, lateAddresses, mended, pluginsFor } from './parsing.ts'

interface Node {
  readonly type: string
  readonly tagName?: string
  readonly value?: string
  properties?: Record<string, unknown>
  children?: Array<Node>
}
const text = (value: string): Node => ({ type: 'text', value })

/** For HTML: what means something in other apps. Not the app's looks, its files, or a picture that it would have to load. */
const forOthers = () => (tree: Node) => {
  const plain = (node: Node, isLinked: boolean): ReadonlyArray<Node> => {
    const { alt, checked, className: _, href, src, ...properties } = node.properties ?? {}
    const to = String(href ?? src ?? '')
    const isWeb = /^(https?|mailto):/i.test(to)
    // The arrow back from a footnote.
    if ('dataFootnoteBackref' in properties) return []
    if (node.tagName === 'input') return [text(checked ? '\u2611' : '\u2610')]
    if (node.tagName === 'img') {
      const name = text(String(alt || src || ''))
      return isWeb && !isLinked ? [{ ...node, tagName: 'a', properties: { href: to }, children: [name] }] : [name]
    }
    const isLink = node.tagName === 'a'
    const children = node.children?.flatMap((child) => plain(child, isLinked || (isLink && isWeb)))
    if (isLink) return isWeb ? [{ ...node, properties: { href: to }, children: children ?? [] }] : (children ?? [])
    // GitHub's text boxes would make Markdown of the table again, with some of this HTML left around it.
    if (node.tagName === 'table') properties.dataPasteMarkdownSkip = ''
    return [{ ...node, properties, ...(children && { children }) }]
  }
  tree.children = tree.children?.flatMap((child) => plain(child, false)) ?? []
}

/** What an agent wrote in Markdown as HTML, for apps that take a paste formatted. `ticketAddress` as in `pluginsFor`. */
export const formatted = (markdown: string, ticketAddress: string | undefined) => {
  const plugins = pluginsFor({ keepsLines: true, ticketAddress })
  return renderToStaticMarkup(
    createElement(Markdown, {
      remarkPlugins: hasLongParagraph(markdown) ? [...plugins, lateAddresses] : plugins,
      rehypePlugins: [forOthers],
      // The mark is only for how the app draws a formula.
      children: mended(markdown).replaceAll(FORMULA, ''),
    }),
  )
}
