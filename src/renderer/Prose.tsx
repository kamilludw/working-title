import { useAtomValue } from '@effect/atom-react'
import { memo, type ReactNode, useContext, useMemo } from 'react'
import Markdown, { type Components, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Boundary } from './Boundary.tsx'
import { blocksOf } from './blocks.ts'
import { CodeBlock } from './CodeBlock.tsx'
import { Diagram } from './Diagram.tsx'
import { Formula } from './Formula.tsx'
import { FileLink, InLink } from './files/FileLink.tsx'
import { FORMULA, markFormulas } from './formulas.ts'
import { keepLines } from './keepLines.ts'
import { limitMarkdown } from './limitMarkdown.ts'
import { lineBreaks } from './lineBreaks.ts'
import { linkTickets } from './linkTickets.ts'
import { loneDefinitions } from './loneDefinitions.ts'
import { RunLink } from './RunLink.tsx'
import { markSpacedPaths } from './spacedPaths.ts'
import { ticketAddressesAtom } from './TicketLink.tsx'
import { placeAtom } from './ui.ts'
import { wholeRows } from './wholeRows.ts'
import { widenFences } from './widenFences.ts'

// The others go through all that is left.
const plugins = [remarkGfm, limitMarkdown, wholeRows, lineBreaks]
/**
 * The parser looks back at each word for a `[` that is still open, which takes seconds in a long paragraph, such as JSON
 * without a fence. Without that, addresses are only made links once it is parsed: `_` in one can then be Markdown.
 */
const LONG = 20_000
const hasLongParagraph = (text: string) =>
  text.length > LONG && text.split(/\n\s*\n/).some(({ length }) => length > LONG)
function lateAddresses(this: { readonly data: () => object }) {
  const data: { micromarkExtensions?: Array<object> } = this.data()
  data.micromarkExtensions ??= []
  data.micromarkExtensions.push({ disable: { null: ['wwwAutolink', 'protocolAutolink', 'emailAutolink'] } })
}
/** The path in a link, without `#a-heading`. GitHub's `#L12` is a line. */
const decoded = (href: string) => {
  const path = href.replace(/#L(\d+).*$/, ':$1').replace(/#.*$/, '')
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
/** What isn't opened still says where it points. */
const Address = ({ children, href }: { readonly children: ReactNode; readonly href: string }) => {
  const inLink = useContext(InLink)
  return !inLink && /^(https?|mailto):/i.test(href) ? (
    // Opened by the main process in the user's browser. Its text may name another place.
    <a href={href} title={href} target="_blank" rel="noreferrer">
      <InLink value>{children}</InLink>
    </a>
  ) : (
    <span title={inLink ? undefined : decoded(href)}>
      <FileLink isAddress text={decoded(href)}>
        {children}
      </FileLink>
    </span>
  )
}
/** Everything but a picture in the address itself, which can be megabytes: `Address` knows what may be opened. */
const addressOf = (url: string) => (/^data:/i.test(url) ? '' : url.replace(/^file:\/\/(?:localhost)?(?=\/)/i, ''))
const components: Components = {
  a: ({ children, href = '' }) => <Address href={href}>{children ?? href}</Address>,
  // Only code in a line: `pre` draws the blocks.
  code: ({ children }) =>
    typeof children !== 'string' ? (
      <code>{children}</code>
    ) : children.startsWith(FORMULA) ? (
      <Formula code={children.slice(FORMULA.length)} />
    ) : (
      <RunLink text={children}>
        <FileLink text={children}>
          <code>{children}</code>
        </FileLink>
      </RunLink>
    ),
  // Loading a remote image would tell its server that, and when, the user read this.
  img: ({ alt, src = '' }) => (
    <Address href={String(src)}>
      <span data-repeated>[image: </span>
      {alt || String(src)}]
    </Address>
  ),
  // A wide one scrolls by itself, as code does.
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
  pre: ({ children, node }) => {
    const [code] = node?.children ?? []
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
    const text = code.children.map((child) => (child.type === 'text' ? child.value : '')).join('')
    const [name = ''] = [code.properties.className].flat()
    const block = { language: String(name).replace(/^language-/, ''), code: text.replace(/\n$/, '') }
    if (block.language === 'mermaid') return <Diagram code={block.code} />
    return block.language === 'math' ? <Formula code={block.code} /> : <CodeBlock {...block} />
  },
}

/** Parsed again only when its own text changes. */
const Block = memo(Markdown)

/** What somebody else wrote, as Markdown. */
export const Prose = (props: {
  readonly text: string
  /** For an agent's words: it writes a paragraph on one line, so another line is meant as one. Files are often wrapped. */
  readonly keepsLines?: boolean
  readonly plugins?: NonNullable<Options['remarkPlugins']>
}) => {
  const addresses = useAtomValue(ticketAddressesAtom)
  const address = addresses[useAtomValue(placeAtom)?.projectId ?? '']
  const all = useMemo(
    (): Options['remarkPlugins'] => [
      ...plugins,
      ...(props.keepsLines ? [loneDefinitions, keepLines] : []),
      ...(props.plugins ?? []),
      ...(address === undefined ? [] : [[linkTickets, address] as [typeof linkTickets, string]]),
    ],
    [props.keepsLines, props.plugins, address],
  )
  const forLong = useMemo((): Options['remarkPlugins'] => [...(all ?? []), lateAddresses], [all])
  // Other plugins may need the whole text, and that one doesn't grow.
  const blocks = props.plugins
    ? [props.text]
    : // Formulas first: they are code then, and no path is looked for in one.
      blocksOf(props.keepsLines ? markSpacedPaths(markFormulas(widenFences(props.text))) : props.text)
  return (
    <div className="prose">
      {blocks.map((block, at) => (
        <Boundary key={at} of={block} instead={() => <p className="whitespace-pre-wrap">{block}</p>}>
          <Block
            remarkPlugins={hasLongParagraph(block) ? forLong : all}
            components={components}
            urlTransform={addressOf}
          >
            {block}
          </Block>
        </Boundary>
      ))}
    </div>
  )
}
