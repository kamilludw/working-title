import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef } from 'react'

/** Enter or clicking elsewhere keeps the new name, Escape the old one. */
export const RenameInput = (props: {
  readonly name: string
  /** Gets the focus after Enter or Escape. */
  readonly focusAfter: RefObject<HTMLElement | null>
  /** Null when there is nothing to change. */
  readonly onDone: (name: string | null) => void
  /** Keeps the new name too when a shortcut leaves the page. Not in a list that only draws the rows in sight. */
  readonly savesOnLeaving?: true
}) => {
  const input = useRef<HTMLInputElement>(null)
  /** Removing the field blurs it too. */
  const closedByKey = useRef(false)
  /** The current name may have changed meanwhile, and an untouched field must not undo that. */
  const opened = useRef(props.name)
  /** While the mouse button is down: saves a field that this press has closed. */
  const press = useRef<{ save?: () => void } | null>(null)
  const latest = useRef(props)
  latest.current = props
  const isDone = useRef(false)
  const { focusAfter } = props
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
    return () => {
      if (closedByKey.current) focusAfter.current?.focus()
    }
  }, [focusAfter])

  // The name of a rename just before this one can arrive late.
  useEffect(() => {
    const field = input.current
    if (field?.value !== opened.current || props.name === opened.current) return
    opened.current = props.name
    field.value = props.name
    field.select()
  }, [props.name])

  // A shorter name moves the sidebar's buttons, and a click only counts where it began. So it is saved on release.
  useEffect(() => {
    const down = ({ button }: PointerEvent) => {
      if (button === 0) press.current = {}
    }
    const up = () => {
      const { save } = press.current ?? {}
      press.current = null
      save?.()
    }
    // `contextmenu`: with that menu open, the release is never reported.
    const ends = ['pointerup', 'pointercancel', 'contextmenu']
    window.addEventListener('pointerdown', down, true)
    for (const end of ends) window.addEventListener(end, up, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      for (const end of ends) window.removeEventListener(end, up, true)
    }
  }, [])

  const save = (value: string) => {
    const name = value.trim()
    isDone.current = true
    props.onDone(name === '' || name === opened.current ? null : name)
  }
  useLayoutEffect(() => {
    const field = input.current
    return () => {
      const name = field?.value.trim()
      const { onDone, savesOnLeaving } = latest.current
      if (savesOnLeaving && !isDone.current && !closedByKey.current && name && name !== opened.current) onDone(name)
    }
  }, [])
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
        if (closedByKey.current || document.activeElement === currentTarget) return
        if (press.current) press.current.save = () => save(currentTarget.value)
        else save(currentTarget.value)
      }}
    />
  )
}
