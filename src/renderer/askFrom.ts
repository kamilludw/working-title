export const asksHere = new WeakMap<Element, () => void>()
/** What the shortcut does instead while `element` has the focus. */
export const askFrom = (element: Element, ask: () => void) => asksHere.set(element, ask)
