import { useAtomValue } from '@effect/atom-react'
import { type DiffLine, diffLines } from '../shared/diffLines.ts'
import type { FileChange } from '../shared/domain.ts'
import type { Written } from '../shared/rpc/files.ts'
import { FileLink, ShortPaths, WrittenLink } from './files/FileLink.tsx'
import { placeAtom } from './ui.ts'

const COLOURS: Readonly<Record<DiffLine['kind'], string>> = {
  added: 'bg-good/10 text-good',
  removed: 'bg-bad/10 text-bad',
  same: '',
  place: 'text-muted',
}

const LOW = 'max-h-96 overflow-auto wrap-normal'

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

/** What happens to a file, and how. `written`: where the chat says so, once it has happened. */
export const FileDiff = (props: {
  readonly change: FileChange
  readonly written?: Written | null
  readonly className?: string
}) => {
  const { diff, kind, lacksDiff, path } = props.change
  const { written } = props
  const place = useAtomValue(placeAtom)
  const name = <ShortPaths>{path}</ShortPaths>
  return (
    <div>
      <p className="text-xs wrap-anywhere text-muted">
        {kind}{' '}
        {written && place && kind !== 'delete' ? (
          <WrittenLink path={path} of={written} place={place}>
            {name}
          </WrittenLink>
        ) : (
          <FileLink isAddress text={path}>
            {name}
          </FileLink>
        )}
        {/* The app's word, which the search in a chat must not find. */}
        {diff === '' && <span data-repeated> ({lacksDiff ? 'no diff' : 'empty'})</span>}
      </p>
      <Diff kind={kind} diff={diff} {...(props.className !== undefined && { className: props.className })} />
    </div>
  )
}
