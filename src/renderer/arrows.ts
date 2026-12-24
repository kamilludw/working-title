import type { KeyboardEvent } from 'react'

const isShown = (element: HTMLElement) => element.checkVisibility({ visibilityProperty: true })
const CONTROLS = 'button:enabled, input:enabled, a[href], [tabindex="0"]'

/** What can have the focus in a row, itself included. */
export const controlsOf = (row: HTMLElement) =>
  (row.matches(CONTROLS) ? [row] : [...row.querySelectorAll<HTMLElement>(CONTROLS)]).filter(isShown)
export const rowsIn = (element: HTMLElement) =>
  [...element.querySelectorAll<HTMLElement>('[data-row]')].filter((row) => isShown(row) && controlsOf(row).length > 0)
export const focusRow = (row: HTMLElement) =>
  (row.querySelector<HTMLElement>('[data-main]') ?? controlsOf(row)[0])?.focus()

/**
 * Up and down go through the rows marked with `data-row`, left and right through what is in one. A row starts at its
 * `data-main`, or else at its first button. For whatever is around the rows.
 */
export const walkRows = (event: KeyboardEvent<HTMLElement>) => {
  const { altKey, ctrlKey, currentTarget, key, metaKey, shiftKey, target } = event
  if (event.defaultPrevented || altKey || ctrlKey || metaKey || shiftKey || !(target instanceof HTMLElement)) return
  const row = target.closest<HTMLElement>('[data-row]')
  if (!row) return
  // Where text is typed the other keys are for the cursor, and up and down only when the field is a row itself.
  const isText = target.matches('input:not([type=checkbox]), textarea, select, [contenteditable]')
  if (isText && (target !== row || !/^Arrow(?:Up|Down)$/.test(key))) return
  const step = { ArrowDown: 1, ArrowUp: -1 }[key]
  const aside = { ArrowRight: 1, ArrowLeft: -1 }[key]
  if (aside) {
    const controls = controlsOf(row)
    controls[controls.indexOf(target) + aside]?.focus()
  } else if (step || key === 'Home' || key === 'End') {
    const rows = rowsIn(currentTarget)
    const to = key === 'Home' ? rows[0] : key === 'End' ? rows.at(-1) : rows[rows.indexOf(row) + (step ?? 0)]
    if (to) focusRow(to)
  } else return
  event.preventDefault()
}

/** Left and right go through the tabs of a `tablist`. */
export const walkTabs = (event: KeyboardEvent<HTMLElement>) => {
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')]
  const at = tabs.indexOf(event.target as HTMLElement)
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
  if (!step || at === -1 || event.metaKey || event.altKey || event.ctrlKey) return
  event.preventDefault()
  tabs.at((at + step) % tabs.length)?.focus()
}
