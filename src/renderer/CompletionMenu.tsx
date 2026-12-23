import { useLayoutEffect, useRef } from 'react'

export interface Completion {
  /** Different for each, and what the mark follows. */
  readonly id: string
  readonly name: string
  readonly detail: string
  /** At the end: what kind of thing it is, when that isn't clear. */
  readonly aside?: string | undefined
}

/** What the text before the caret can become. The message box keeps the focus and has the keys. */
export const CompletionMenu = (props: {
  readonly id: string
  readonly label: string
  readonly completions: ReadonlyArray<Completion>
  /** Which one Enter takes. -1 for none. */
  readonly marked: number
  readonly note: string | null
  readonly onMark: (id: string) => void
  readonly onChoose: (id: string) => void
}) => {
  const option = useRef<HTMLDivElement>(null)
  const { completions, marked, note } = props
  // Not on every render, or the user couldn't scroll while the agent works.
  useLayoutEffect(() => {
    option.current?.scrollIntoView({ block: 'nearest' })
  }, [completions[marked]?.id, completions.length])
  if (completions.length === 0 && note === null) return null
  return (
    <div className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-panel p-1 text-xs shadow-lg">
      <div id={props.id} role="listbox" aria-label={props.label}>
        {completions.map(({ aside, detail, id, name }, index) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the message box has the focus and the keys.
          <div
            key={id}
            ref={index === marked ? option : null}
            id={`${props.id}-${index}`}
            role="option"
            tabIndex={-1}
            aria-selected={index === marked}
            className="flex cursor-default gap-3 rounded px-2 py-1 aria-selected:bg-line"
            title={detail}
            // Keeps the focus in the message box.
            onPointerDown={(event) => event.preventDefault()}
            onPointerMove={() => props.onMark(id)}
            onClick={() => props.onChoose(id)}
          >
            <span className="shrink-0">{name}</span>
            <span className="min-w-0 flex-1 truncate text-muted">{detail}</span>
            {aside && <span className="shrink-0 text-muted">{aside}</span>}
          </div>
        ))}
      </div>
      {note !== null && (
        <p role="status" className="px-2 py-1 text-muted">
          {note}
        </p>
      )}
    </div>
  )
}
