let selected = ''
let isSeen = false

export const isField = (element: EventTarget | null) =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement

// Going to the message box takes the selection away, so it is kept from before.
document.addEventListener('selectionchange', () => {
  if (isField(document.activeElement)) return
  selected = document.getSelection()?.toString().trim() ?? ''
  isSeen = true
})
document.addEventListener('focusin', ({ target }) => {
  // What was selected before a dialog, such as the palette, counts for what is chosen there.
  if (isField(target) && !target.closest('dialog')) isSeen = false
})

/** What the user selected last, other than in a field. */
export const lastSelection = () => selected
/** The same, but not once a field took it away. */
export const selectedNow = () => (isSeen ? selected : '')
/** It was for one message. */
export const forgetSelection = () => {
  selected = ''
}
