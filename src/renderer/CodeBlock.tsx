import { useEffect, useMemo, useState } from 'react'
import { CopyButton } from './CopyButton.tsx'
import { Diff } from './Diff.tsx'
import type { Highlighter } from './highlight.ts'

/** Parsing more than this at each new word would be felt. */
const MAX_HIGHLIGHTED = 50_000

/** Text for people, with each paragraph on one line. Others may be drawings, which would fall apart. */
const WRAPPED: ReadonlySet<string> = new Set(['markdown', 'md'])

/** By language. Those that are here colour a block at once, without a moment of plain text. */
const highlighters = new Map<string, Highlighter | null>()
const load = async (language: string) => {
  // Loaded apart from the page, which starts faster without it.
  const { highlighterFor } = await import('./highlight.ts')
  highlighters.set(language, await highlighterFor(language).catch(() => null))
}

export const CodeBlock = (props: {
  readonly language: string
  readonly code: string
  /** When only its start is in sight. What is copied is still all of it. */
  readonly shown?: string
}) => {
  const { language, shown: code = props.code } = props
  const [, setLoaded] = useState(0)
  const highlight = highlighters.get(language)
  useEffect(() => {
    let shown = true
    if (language !== '' && !highlighters.has(language)) void load(language).then(() => shown && setLoaded(Date.now()))
    return () => {
      shown = false
    }
  }, [language])
  const tokens = useMemo(() => (code.length > MAX_HIGHLIGHTED ? null : highlight?.(code)), [code, highlight])
  return (
    <div className="flex items-start rounded-lg border border-line bg-panel">
      {language === 'diff' ? (
        <Diff kind="part" diff={code} />
      ) : (
        <pre className={WRAPPED.has(language) ? 'whitespace-pre-wrap' : undefined}>
          <code>
            {tokens
              ? tokens.map(({ classes, text }, at) =>
                  classes ? (
                    <span key={at} className={classes}>
                      {text}
                    </span>
                  ) : (
                    text
                  ),
                )
              : code}
          </code>
        </pre>
      )}
      {/* Beside the code, or it would cover the end of a long line. */}
      <span className="flex p-1.5">
        <CopyButton label="Copy code" text={props.code} formatting={WRAPPED.has(language) && {}} />
      </span>
    </div>
  )
}
