import type { KeyboardEvent } from 'react'
import { IconButton } from './Icon.tsx'

/** Starts at the newest match. Enter goes back in time, ⇧Enter forward. */
export const FindBar = (props: {
  /** What it finds things in. */
  readonly label: string
  readonly query: string
  /** The match in sight, from 1. */
  readonly at: number
  readonly count: number
  /** The query is newer than the count. */
  readonly stale?: boolean
  readonly onQuery: (query: string) => void
  /** By -1 for an older match, 1 for a newer one. */
  readonly onStep: (step: 1 | -1) => void
  readonly onClose: () => void
}) => {
  const none = props.count === 0
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') props.onClose()
    else if (event.key === 'Enter') (none && !props.stale) || props.onStep(event.shiftKey ? 1 : -1)
    else return
    event.preventDefault()
  }
  return (
    <search className="absolute top-2 right-4 z-10 flex items-center rounded-lg border border-line bg-panel py-0.5 pr-0.5 pl-3 text-xs shadow-lg">
      <input
        // biome-ignore lint/a11y/noAutofocus: the user just asked for it.
        autoFocus
        aria-label={props.label}
        placeholder="Find"
        className="w-44 bg-transparent py-1"
        // It has the focus for as long as it is there.
        style={{ outline: 'none' }}
        value={props.query}
        onFocus={({ target }) => target.select()}
        onChange={({ target }) => props.onQuery(target.value)}
        onKeyDown={onKeyDown}
      />
      <span role="status" className="px-2 text-muted tabular-nums">
        {props.query.trim() !== '' && (none ? !props.stale && 'None' : `${props.at} of ${props.count}`)}
      </span>
      <IconButton icon="arrowUp" label="Previous match" disabled={none} onClick={() => props.onStep(-1)} />
      <IconButton icon="arrowDown" label="Next match" disabled={none} onClick={() => props.onStep(1)} />
      <IconButton icon="close" label="Close" onClick={props.onClose} />
    </search>
  )
}
