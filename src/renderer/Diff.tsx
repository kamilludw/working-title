import type { FileChange } from '../shared/domain.ts'
import { type DiffLine, diffLines } from './diffLines.ts'
import { FileLink, ShortPaths } from './files/FileLink.tsx'

const COLOURS: Readonly<Record<DiffLine['kind'], string>> = {
  added: 'bg-good/10 text-good',
  removed: 'bg-bad/10 text-bad',
  same: '',
  place: 'text-muted',
}

const LOW = 'max-h-96 overflow-auto'

export const Diff = (props: {
  readonly diff: string
  readonly kind: Parameters<typeof diffLines>[0]
  readonly className?: string
}) => (
  <pre className={`font-mono text-xs whitespace-pre-wrap ${props.className ?? LOW}`}>
    {diffLines(props.kind, props.diff).map(({ kind, text }, at) => (
      <span key={at} className={`block min-h-[1lh] ${COLOURS[kind]}`}>
        {text}
      </span>
    ))}
  </pre>
)

/** What happens to a file, and how. */
export const FileDiff = (props: { readonly change: FileChange; readonly className?: string }) => {
  const { diff, kind, path } = props.change
  return (
    <div>
      <p className="text-xs wrap-anywhere text-muted">
        {kind}{' '}
        <FileLink text={path}>
          <ShortPaths>{path}</ShortPaths>
        </FileLink>
        {/* The app's word, which the search in a chat must not find. */}
        {diff === '' && <span data-repeated> (empty)</span>}
      </p>
      <Diff kind={kind} diff={diff} {...(props.className !== undefined && { className: props.className })} />
    </div>
  )
}
