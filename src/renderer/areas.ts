import { useEffect } from 'react'
import { focusRow, rowsIn } from './arrows.ts'

/** The parts of the window, marked with `data-area`: sidebar, chat, panel, terminal. */
const areas = () => [...document.querySelectorAll<HTMLElement>('[data-area]')].filter((area) => area.checkVisibility())

const FOCUSABLE = 'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]'
/**
 * Where one begins: what says so, the terminal's own field, what is open in a list, its first row, an editor, a tab.
 * First in the half of the editor where the user works, as the focus in the other one would make it that.
 */
const STARTS = [
  '[data-start]',
  '.xterm-helper-textarea',
  '[aria-current=true]',
  '[data-main]',
  '[data-active] .cm-content',
  '[data-active] [aria-selected=true]',
  '.cm-content',
  '[aria-selected=true]',
  FOCUSABLE,
]

/** Where the focus was last in each. */
const last = new WeakMap<Element, HTMLElement>()
/** The same for the whole window, and how far down that was. */
let latest: {
  readonly area: HTMLElement
  readonly name: string | null
  readonly target: HTMLElement
  readonly top: number
} | null = null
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
    latest = { area, name: area.ariaLabel, target, top: target.getBoundingClientRect().top }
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
  const canHaveIt = (one: HTMLElement) =>
    (one.tabIndex >= 0 || one.isContentEditable) && !one.matches(':disabled') && one.checkVisibility()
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

/** Those that are shown, the best first: `which`, then what is there instead of it, and the sidebar last. */
const partsFor = (which: string) => {
  const rank = (area: HTMLElement) => (area.matches(which) ? 0 : area.matches('nav') ? 2 : 1)
  return areas().sort((a, b) => rank(a) - rank(b))
}
/**
 * Whether arrow keys have somewhere to go on when a row is gone, see `useLostRows`: not in a part that went with it, nor
 * where another panel is now.
 */
export const hasRowsLeft = () =>
  latest?.area.isConnected === true && latest.area.ariaLabel === latest.name && rowsIn(latest.area).length > 0

/** Puts the focus back when what had it is gone or hidden: to `which` part, or the next best that can have it. */
export const keepFocus = (which: string) => {
  const { activeElement, body } = document
  // What is hidden keeps it until the window is drawn again.
  if (activeElement !== body && activeElement?.checkVisibility()) return
  if (document.querySelector('dialog[open]')) return
  const [start] = partsFor(which).flatMap((area) => startOf(area) ?? [])
  // It may go on out of sight, but what the user looks at stays there.
  start?.focus({ preventScroll: true })
  kept = document.activeElement
}
/** Whether nobody has the focus, or only what got it from `keepFocus`, so that it may still go to a better place. */
export const isFocusFree = () => [kept, document.body, null].includes(document.activeElement)

/** Lets what comes next take the focus from what has it, which keeps it when nothing does. */
export const offerFocus = () => {
  kept = document.activeElement
}

/** For what takes a while to be there. Tells later whether it may take the focus: not when the user went elsewhere. */
export const askForFocus = () => {
  const from = document.activeElement
  const before = { acts, clicks }
  return () => {
    if (acts === before.acts || isFocusFree()) return true
    return document.activeElement === from && clicks === before.clicks
  }
}

/**
 * For what opens a chat, a file or a list only after a while. Tells later whether it may: not once the user did anything else, also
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
