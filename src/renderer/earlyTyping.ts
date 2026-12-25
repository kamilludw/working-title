/**
 * Takes what the user types while a new chat isn't there yet. It would go into the chat that is still shown, and Enter
 * would send it there. The new chat's message box gets it once that takes the focus.
 */
export const catchTyping = () => {
  const field = document.createElement('textarea')
  field.setAttribute('aria-label', 'Message for the new chat')
  field.className = 'pointer-events-none fixed top-0 left-0 size-px opacity-0'
  const before = document.activeElement
  // Nothing is sent that the user can't see.
  field.addEventListener('keydown', (event) => event.key === 'Enter' && !event.shiftKey && event.preventDefault())
  document.body.append(field)
  field.focus()
  const isFocused = () => document.activeElement === field
  return {
    /** The chat is there. `use` gets what was typed, unless that is nothing. */
    handOver: (use: (text: string) => void) => {
      const end = () => {
        field.remove()
        if (field.value !== '') use(field.value)
      }
      if (!isFocused()) return end()
      field.addEventListener('blur', end, { once: true })
      // In case nothing takes the focus.
      setTimeout(() => field.blur(), 1_000)
    },
    /** There will be no new chat. */
    cancel: () => {
      if (isFocused() && before instanceof HTMLElement) before.focus()
      field.remove()
    },
  }
}
