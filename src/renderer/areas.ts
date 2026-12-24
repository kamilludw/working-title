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
document.addEventListener('focusin', ({ target }) => {
  const area = target instanceof HTMLElement && target.closest<HTMLElement>('[data-area]')
  if (!area) return
  last.set(area, target)
  latest = { area, target, top: target.getBoundingClientRect().top }
})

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

/** Puts the focus back when what had it is gone: to `which` part, where there is one. */
export const keepFocus = (which: 'nav' | 'main' | 'aside') => {
  if (document.activeElement !== document.body || document.querySelector('dialog[open]')) return
  const area = areas().find((one) => one.matches(which)) ?? areas()[0]
  if (area) startOf(area)?.focus()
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
