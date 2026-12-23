import { type DiffLine, diffLines } from './diffLines.ts'

const COLOURS: Readonly<Record<DiffLine['kind'], string>> = {
  added: 'bg-good/10 text-good',
  removed: 'bg-bad/10 text-bad',
  same: '',
  place: 'text-muted',
}

export const Diff = ({ diff, kind }: { readonly diff: string; readonly kind: Parameters<typeof diffLines>[0] }) => (
  <pre className="max-h-96 overflow-auto font-mono text-xs whitespace-pre-wrap">
    {diffLines(kind, diff).map(({ kind, text }, at) => (
      <span key={at} className={`block min-h-[1lh] ${COLOURS[kind]}`}>
        {text}
      </span>
    ))}
  </pre>
)
