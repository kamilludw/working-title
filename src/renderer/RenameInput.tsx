import { type KeyboardEvent, type RefObject, useEffect, useRef } from 'react'

/** Enter or clicking elsewhere keeps the new name, Escape the old one. */
export const RenameInput = (props: {
  readonly name: string
  /** Gets the focus after Enter or Escape. */
  readonly focusAfter: RefObject<HTMLElement | null>
  /** Null when there is nothing to change. */
  readonly onDone: (name: string | null) => void
}) => {
  const input = useRef<HTMLInputElement>(null)
  /** Removing the field blurs it too. */
  const closedByKey = useRef(false)
  /** The current name may have changed meanwhile, and an untouched field must not undo that. */
  const opened = useRef(props.name)
  const { focusAfter } = props
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
    return () => {
      if (closedByKey.current) focusAfter.current?.focus()
    }
  }, [focusAfter])

  const save = (value: string) => {
    const name = value.trim()
    props.onDone(name === '' || name === opened.current ? null : name)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // `isComposing`: Enter and Escape also end a word in Japanese, Chinese and Korean input.
    if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    if (event.repeat || closedByKey.current) return
    closedByKey.current = true
    if (event.key === 'Enter') save(event.currentTarget.value)
    else props.onDone(null)
  }
  return (
    <input
      ref={input}
      aria-label="New name"
      defaultValue={props.name}
      className="min-w-0 flex-1 rounded border border-line bg-bg px-1"
      onKeyDown={onKeyDown}
      onBlur={({ currentTarget }) => {
        // Still the active element when only the window lost the focus.
        if (!closedByKey.current && document.activeElement !== currentTarget) save(currentTarget.value)
      }}
    />
  )
}
