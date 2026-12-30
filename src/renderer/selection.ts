let selected = ''

export const isField = (element: EventTarget | null) =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement

// Going to the message box takes the selection away, so it is kept from before.
document.addEventListener('selectionchange', () => {
  if (!isField(document.activeElement)) selected = document.getSelection()?.toString().trim() ?? ''
})

/** What the user selected last, other than in a field. */
export const lastSelection = () => selected
/** It was for one message. */
export const forgetSelection = () => {
  selected = ''
}
