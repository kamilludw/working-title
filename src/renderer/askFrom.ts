const asksHere = new WeakMap<Element, () => void>()
/** What the shortcut does instead while `element` has the focus. */
export const askFrom = (element: Element, ask: () => void) => asksHere.set(element, ask)
export const askHere = () => document.activeElement && asksHere.get(document.activeElement)
