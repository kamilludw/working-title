import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CodeBlock } from './CodeBlock.tsx'

const plugins = [remarkGfm]
const components: Components = {
  // Opened by the main process in the user's browser.
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  // Loading a remote image would tell its server that, and when, the user read this.
  img: ({ alt }) => <span>[image: {alt}]</span>,
  pre: ({ children, node }) => {
    const [code] = node?.children ?? []
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
    const text = code.children.map((child) => (child.type === 'text' ? child.value : '')).join('')
    const [name = ''] = [code.properties.className].flat()
    return <CodeBlock language={String(name).replace(/^language-/, '')} code={text.replace(/\n$/, '')} />
  },
}

/** What an agent writes. */
export const Prose = ({ text }: { readonly text: string }) => (
  <div className="prose">
    <Markdown remarkPlugins={plugins} components={components}>
      {text}
    </Markdown>
  </div>
)
