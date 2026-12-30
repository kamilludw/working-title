/** What the keyboard is at: a button, a line that opens, or the marked row of a tree. */
const marked = () => {
  const focused = document.activeElement
  if (!focused?.matches('button, summary, [role=tree]')) return null
  return document.getElementById(focused.getAttribute('aria-activedescendant') ?? '') ?? focused
}
export const hasMenuFocus = () => marked() !== null

/** What a right-click on it does. */
export const openMenu = () => {
  const element = marked()
  if (!element) return
  const { bottom, left } = element.getBoundingClientRect()
  const at = { clientX: left + 8, clientY: bottom }
  element.dispatchEvent(new MouseEvent('contextmenu', { ...at, bubbles: true, cancelable: true }))
}
