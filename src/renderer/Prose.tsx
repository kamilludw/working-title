import { memo, type ReactNode, useContext, useMemo } from 'react'
import Markdown, { type Components } from 'react-markdown'
import { Boundary } from './Boundary.tsx'
import { blocksOf } from './blocks.ts'
import { CodeBlock } from './CodeBlock.tsx'
import { CommitLink, CommitsContext } from './CommitLink.tsx'
import { Diagram } from './Diagram.tsx'
import { Formula } from './Formula.tsx'
import { FileLink, InLink } from './files/FileLink.tsx'
import { FORMULA } from './formulas.ts'
import { linkCommits } from './linkCommits.ts'
import { markFigures } from './markFigures.ts'
import { addressAt } from './markQuotes.ts'
import { hasLongParagraph, lateAddresses, mended, type Plugins, pluginsFor } from './parsing.ts'
import { RunLink } from './RunLink.tsx'
import { useTicketAddress } from './TicketLink.tsx'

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
const Address = ({
  children,
  href,
  quote,
}: {
  readonly children: ReactNode
  readonly href: string
  readonly quote?: string | undefined
}) => {
  const inLink = useContext(InLink)
  return !inLink && /^(https?|mailto):/i.test(href) ? (
    // Opened by the main process in the user's browser. Its text may name another place.
    <a
      href={href}
      title={href}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        const address = quote === undefined ? null : addressAt(href, quote)
        if (address === null) return
        // Not as its `href`, which the pointer shows and Copy Link takes.
        event.preventDefault()
        window.open(address, '_blank', 'noreferrer')
      }}
    >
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
  a: ({ children, href = '', node }) => {
    const { dataCommit: commit, dataQuote } = node?.properties ?? {}
    return commit === undefined ? (
      <Address href={href} quote={dataQuote === undefined ? undefined : String(dataQuote)}>
        {children ?? href}
      </Address>
    ) : (
      <CommitLink commit={String(commit)}>{children}</CommitLink>
    )
  },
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
  /** For `Sourced`, which says where a number comes from. */
  readonly marksFigures?: boolean
  readonly plugins?: Plugins
}) => {
  const address = useTicketAddress()
  const commits = useContext(CommitsContext)
  const all = useMemo(
    () => [
      ...pluginsFor({ keepsLines: props.keepsLines === true, plugins: props.plugins, ticketAddress: address }),
      ...(commits.length > 0 ? [[linkCommits, commits] as [typeof linkCommits, typeof commits]] : []),
      ...(props.marksFigures ? [markFigures] : []),
    ],
    [props.keepsLines, props.marksFigures, props.plugins, address, commits],
  )
  const forLong = useMemo(() => [...all, lateAddresses], [all])
  // Other plugins may need the whole text, and that one doesn't grow.
  const blocks = props.plugins ? [props.text] : blocksOf(props.keepsLines ? mended(props.text) : props.text)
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
