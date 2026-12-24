import type { KeyboardEvent } from 'react'

/** ⌘⏎ finishes a form from any of its fields, also one with several lines, where Enter is for the next line. */
export const onFinishKey = (finish: (form: HTMLFormElement) => void) => (event: KeyboardEvent<HTMLFormElement>) => {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
  // On a button, Enter presses that one.
  if (!(event.target instanceof Element && event.target.matches('input, textarea, select'))) return
  event.preventDefault()
  if (!event.repeat) finish(event.currentTarget)
}
export const submitOnKey = onFinishKey((form) => form.requestSubmit())
