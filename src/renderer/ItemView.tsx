import { memo, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Item, ItemStatus, ThreadId } from '../shared/domain.ts'
import { FileLink } from './files/FileLink.tsx'
import { MessageActions } from './MessageActions.tsx'

const plugins = [remarkGfm]
/** The path in a link, without `#a-heading`. GitHub's `#L12` is a line. */
const decoded = (href: string) => {
  const path = href.replace(/#L(\d+).*$/, ':$1').replace(/#.*$/, '')
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
const components: Components = {
  // Opened by the main process in the user's browser.
  a: ({ children, href = '' }) =>
    /^(https?|mailto):/.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <FileLink text={decoded(href)}>{children}</FileLink>
    ),
  // A block of code is one too, but always has a line break.
  code: ({ children, className }) => {
    const code = <code className={className}>{children}</code>
    return typeof children === 'string' && !children.includes('\n') ? <FileLink text={children}>{code}</FileLink> : code
  },
  // Loading a remote image would tell its server that, and when, the user read this.
  img: ({ alt }) => <span>[image: {alt}]</span>,
}

export const Prose = ({ children }: { readonly children: string }) => (
  <div className="prose">
    <Markdown remarkPlugins={plugins} components={components}>
      {children}
    </Markdown>
  </div>
)

const STATUS: Record<ItemStatus, string | null> = {
  running: 'running',
  completed: null,
  failed: 'failed',
  declined: 'declined',
  interrupted: 'stopped',
}

const Details = (props: { readonly summary: string; readonly status: ItemStatus; readonly children: ReactNode }) => {
  const status = STATUS[props.status]
  return (
    <details className="rounded-lg border border-line">
      <summary className="flex cursor-pointer items-baseline gap-3 px-3 py-1.5 text-xs">
        <code className="flex-1 truncate font-mono">{props.summary}</code>
        {status && <span className={props.status === 'failed' ? 'text-bad' : 'text-muted'}>{status}</span>}
      </summary>
      <div className="space-y-3 border-t border-line px-3 py-2">{props.children}</div>
    </details>
  )
}

const Output = ({ children }: { readonly children: string }) => (
  <pre className="max-h-96 overflow-auto font-mono text-xs whitespace-pre-wrap">{children}</pre>
)

interface Props {
  readonly item: Item
  readonly threadId: ThreadId
  readonly working: boolean
}

/** Memoised: while one item streams, the rest of the transcript keeps its identity and skips rendering. */
export const ItemView = memo(({ item, threadId, working }: Props) => {
  const { content, status } = item
  switch (content._tag) {
    case 'UserMessage':
      return (
        <div className="flex flex-row-reverse flex-wrap items-center gap-x-1 gap-y-2">
          <div className="w-fit max-w-[85%] rounded-lg bg-panel px-3 py-2 whitespace-pre-wrap">{content.text}</div>
          <MessageActions threadId={threadId} itemId={item.id} text={content.text} working={working} />
        </div>
      )
    case 'AgentMessage':
      return <Prose>{content.text}</Prose>
    case 'Reasoning':
      return content.text === '' ? null : <p className="whitespace-pre-wrap text-muted">{content.text}</p>
    case 'Notice':
      return <p className={status === 'failed' ? 'text-bad' : 'text-muted'}>{content.text}</p>
    case 'FilesRestored':
      return (
        <div className="flex flex-wrap items-center gap-1 text-muted">
          <p title={content.changes.map(({ path }) => path).join('\n')}>
            Put {content.changes.length === 1 ? '1 file' : `${content.changes.length} files`}{' '}
            {content.to === null ? 'back again' : `back as before “${content.to}”`}
          </p>
          <MessageActions threadId={threadId} itemId={item.id} text={null} working={working} />
        </div>
      )
    case 'Command':
      return (
        <Details summary={content.command} status={status}>
          <Output>{`$ ${content.command}\n${content.output}`}</Output>
        </Details>
      )
    case 'FileChange':
      return (
        <Details summary={`Changed ${content.changes.map((change) => change.path).join(', ')}`} status={status}>
          {content.changes.map((change) => (
            <div key={change.path}>
              <p className="text-xs text-muted">
                {change.kind} <FileLink text={change.path}>{change.path}</FileLink>
              </p>
              <Output>{change.diff}</Output>
            </div>
          ))}
        </Details>
      )
    case 'Tool':
      return (
        <Details summary={content.name} status={status}>
          <Output>{content.input}</Output>
          {content.output && <Output>{content.output}</Output>}
        </Details>
      )
  }
})
