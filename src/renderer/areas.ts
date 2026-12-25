import { useEffect } from 'react'
import { focusRow, rowsIn } from './arrows.ts'

/** The parts of the window, marked with `data-area`: sidebar, chat, panel, terminal. */
const areas = () => [...document.querySelectorAll<HTMLElement>('[data-area]')].filter((area) => area.checkVisibility())

const FOCUSABLE = 'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]'
/** Where one begins: what says so, the terminal's own field, what is open in a list, its first row, an editor, a tab. */
const STARTS = [
  '[data-start]',
  '.xterm-helper-textarea',
  '[aria-current=true]',
  '[data-main]',
  '.cm-content',
  '[aria-selected=true]',
  FOCUSABLE,
]

/** Where the focus was last in each. */
const last = new WeakMap<Element, HTMLElement>()
/** The same for the whole window, and how far down that was. */
let latest: { readonly area: HTMLElement; readonly target: HTMLElement; readonly top: number } | null = null
/** Held for another key, or on the way to another app. */
const MODIFIERS = ['Meta', 'Control', 'Alt', 'Shift']
/** Whether a key press does something new: not when it is only held, or a modifier alone. */
export const isAct = ({ key, repeat }: Pick<KeyboardEvent, 'key' | 'repeat'>) => !repeat && !MODIFIERS.includes(key)
/** How often the user did something. */
let acts = 0
/** How often that was a click, which is a choice also where the focus already is. */
let clicks = 0
/** Where the app itself put the focus, which is nobody's choice. Null once the user clicks or the focus moves on. */
let kept: Element | null = null
// Unit tests have no window.
if (typeof window !== 'undefined') {
  document.addEventListener('focusin', ({ target }) => {
    kept = null
    const area = target instanceof HTMLElement && target.closest<HTMLElement>('[data-area]')
    if (!area) return
    last.set(area, target)
    latest = { area, target, top: target.getBoundingClientRect().top }
  })
  // Before a shortcut that asks for the focus is heard.
  window.addEventListener('keydown', (event) => isAct(event) && acts++, { capture: true })
  let before = { acts, clicks }
  window.addEventListener(
    'pointerdown',
    ({ target }) => {
      before = { acts, clicks }
      // An impatient press on the button that is at it already.
      if (target instanceof Element && target.closest(':disabled')) return
      kept = null
      acts++
      clicks++
    },
    { capture: true },
  )
  // The second half of a double click belongs to the first. The event before this one can't tell, and this one isn't
  // sent where that was prevented.
  window.addEventListener(
    'mousedown',
    ({ detail }) => {
      if (detail > 1) ({ acts, clicks } = before)
    },
    { capture: true },
  )
}

const startOf = (area: HTMLElement) => {
  const canHaveIt = (one: HTMLElement) => (one.tabIndex >= 0 || one.isContentEditable) && one.checkVisibility()
  // The sidebar is for going to another chat, from the one that is shown.
  const before = area.matches('nav') ? undefined : last.get(area)
  if (before && area.contains(before) && canHaveIt(before)) return before
  return STARTS.flatMap((which) => [...area.querySelectorAll<HTMLElement>(which)]).find(canHaveIt)
}

/** Moves the focus to the next part of the window, or the one before. */
export const goToArea = (step: 1 | -1) => {
  const all = areas()
  const { activeElement, body } = document
  const at = all.findIndex((area) => (activeElement === body ? area === latest?.area : area.contains(activeElement)))
  const others = [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))]
  const starts = others.flatMap((area) => startOf(area) ?? [])
  starts.at(step === 1 ? 0 : -1)?.focus()
}

/**
 * Puts the focus back when what had it is gone or hidden: to `which` part, where that is shown, or to what is shown
 * instead of it.
 */
export const keepFocus = (which: string) => {
  const { activeElement, body } = document
  // What is hidden keeps it until the window is drawn again.
  if (activeElement !== body && activeElement?.checkVisibility()) return
  if (document.querySelector('dialog[open]')) return
  const shown = areas()
  const area = shown.find((one) => one.matches(which)) ?? shown.find((one) => !one.matches('nav')) ?? shown[0]
  if (!area) return
  startOf(area)?.focus()
  kept = document.activeElement
}

/** For what takes a while to be there. Tells later whether it may take the focus: not when the user went elsewhere. */
export const askForFocus = () => {
  const from = document.activeElement
  const before = { acts, clicks }
  return () => {
    const { activeElement } = document
    if (acts === before.acts || [kept, document.body, null].includes(activeElement)) return true
    return activeElement === from && clicks === before.clicks
  }
}

/**
 * For what opens another chat only after a while. Tells later whether it may: not once the user did anything else, also
 * where the focus already was, nor when something else is `opened` by then.
 */
export const askToOpen = (opened: () => unknown) => {
  const before = { acts, opened: opened() }
  return () => acts === before.acts && opened() === before.opened
}

/** When the row with the focus is gone, say because its file was staged, arrow keys go on from where it was. */
export const useLostRows = () =>
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      if (!latest || latest.target.isConnected || document.activeElement !== document.body) return
      if (document.querySelector('dialog[open]')) return
      const { area, top } = latest
      const distance = (row: HTMLElement) => Math.abs(row.getBoundingClientRect().top - top)
      const [nearest] = rowsIn(area).sort((a, b) => distance(a) - distance(b))
      if (!nearest) return
      event.preventDefault()
      focusRow(nearest)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
