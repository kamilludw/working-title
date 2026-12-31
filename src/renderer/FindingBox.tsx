import { useAtomValue } from '@effect/atom-react'
import { useEffect, useRef } from 'react'
import { askedText, type Finding, placeOf } from '../shared/findings.ts'
import { legible } from '../shared/legible.ts'
import type { Comparison } from '../shared/rpc/git.ts'
import { isShortcut } from '../shared/shortcuts.ts'
import { InlineCode } from './InlineCode.tsx'
import { cutQuote } from './review.ts'
import { commentOf, type FoundAt, stateOf } from './reviewFindings.ts'
import { decisionsAtom, type Tour, useTourSteps } from './tour.ts'

const BUTTON = 'rounded border border-line bg-bg px-2 py-0.5 text-xs hover:bg-line'

/** One finding, with a key for each thing that can be done with it. */
export const FindingBox = (props: {
  readonly tour: Tour
  readonly path: string
  /** Its lines, null where they weren't found. */
  readonly spot: FoundAt | null
  /** The list of changes that has its file. Null outside of it. */
  readonly madeOn: Comparison['_tag'] | null
}) => {
  const { madeOn, path, spot, tour } = props
  const { at, by, card, findings } = tour
  const finding = findings[at] as Finding
  const decisions = useAtomValue(decisionsAtom(card))
  const { decide, end, go } = useTourSteps(tour)
  const first = useRef<HTMLButtonElement>(null)
  // After the editor has put it in its place, and that scrolls there.
  useEffect(() => {
    if (tour.mayFocus()) first.current?.focus()
  }, [])
  const comment = () => ({
    ...commentOf(finding, { path, spot, isListed: madeOn !== null }),
    ...(madeOn && { madeOn }),
  })
  const keys: Readonly<Record<string, () => void>> = {
    D: () => decide('dismissed', comment()),
    ArrowDown: () => go(at + 1),
    ArrowUp: () => go(at - 1),
    Escape: end,
  }
  const state = stateOf(findings, decisions, at)
  return (
    <section
      aria-label={`Finding ${at + 1} of ${findings.length}`}
      className="scroll-my-10 border-y border-line bg-panel px-3 py-2 font-sans text-xs"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        const press = Object.keys(keys).find((key) => isShortcut(event, key))
        // Held down, a key would decide about all of them.
        const isHeld = event.repeat && !event.key.startsWith('Arrow')
        if (press === undefined && !(isHeld && event.key === 'Enter')) return
        event.preventDefault()
        event.stopPropagation()
        if (press !== undefined && !isHeld) keys[press]?.()
      }}
    >
      <p className="text-muted">
        {by} · {at + 1} of {findings.length}
        {state !== 'open' && ` · ${state}`}
      </p>
      {madeOn === null && path !== '' && (
        <p className="mt-1 font-mono wrap-anywhere">{placeOf({ ...finding, file: legible(path) })}</p>
      )}
      {spot === null && finding.code.trim() !== '' && (
        <pre className="mt-1 overflow-x-auto font-mono text-muted">{legible(cutQuote(finding.code).join('\n'))}</pre>
      )}
      {finding.asked && <p className="mt-1 wrap-anywhere first-letter:uppercase">{askedText(finding.asked)}</p>}
      <p className="mt-1 text-sm font-medium wrap-anywhere">
        <InlineCode text={finding.summary} />
      </p>
      {finding.failure !== '' && (
        <p className="mt-1 wrap-anywhere">
          <InlineCode text={finding.failure} />
        </p>
      )}
      <div className="mt-2 flex gap-2">
        <button ref={first} type="button" className={BUTTON} onClick={() => decide('fix', comment())}>
          Fix <kbd className="ml-1 font-sans text-muted">⏎</kbd>
        </button>
        <button type="button" className={BUTTON} onClick={() => decide('dismissed', comment())}>
          Dismiss <kbd className="ml-1 font-sans text-muted">D</kbd>
        </button>
      </div>
    </section>
  )
}
