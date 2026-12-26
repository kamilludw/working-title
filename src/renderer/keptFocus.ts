import { hasRowsLeft, keepFocus } from './areas.ts'
import { controlsOf } from './arrows.ts'

/** The control with the focus, and where it is. */
interface Held {
  readonly target: HTMLElement
  readonly area: string
  readonly row: HTMLElement | null
  /** What is marked with `data-keep` around it. */
  readonly keeper: HTMLElement | null
  /** Of the row, when that is in the keeper. */
  readonly list: HTMLElement | null
  readonly at: number
  /** How many controls of the row come after it: what is new in a row, such as Send, is in front. */
  readonly after: number
  /** Whether the user pressed it. A row that goes by itself mustn't put the next one under a key about to be pressed. */
  readonly pressed: boolean
}
let held: Held | null = null
let wasDisabled = false

const release = () => {
  observer.disconnect()
  held = null
  wasDisabled = false
}
const hold = (pressed: boolean) => {
  release()
  const target = document.activeElement
  if (!(target instanceof HTMLElement) || target === document.body) return
  const keeper = target.closest<HTMLElement>('[data-keep]')
  const row = target.closest<HTMLElement>('li, [data-row]')
  const list = row && keeper?.contains(row) ? row.parentElement : null
  const controls = row ? controlsOf(row) : []
  held = {
    target,
    area: target.closest('[data-area]')?.localName ?? 'main',
    row,
    keeper,
    list,
    at: row && list ? [...list.children].indexOf(row) : 0,
    after: controls.length - 1 - controls.indexOf(target),
    pressed,
  }
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['disabled'] })
}

/** What gets it in the row that is left, in the next one or the one before, or else what is there for an empty list. */
const nextOf = ({ after, at, keeper, list, pressed, row }: Held) => {
  if (row?.isConnected) return controlsOf(row)[0]
  if (list?.isConnected) {
    if (!pressed) return undefined
    const next = list.children[at] ?? list.children[at - 1]
    const safe = next?.querySelector<HTMLElement>('[data-next]')
    if (safe) return safe
    const controls = next instanceof HTMLElement ? controlsOf(next) : []
    if (controls.length > 0) return controls.at(-1 - after) ?? controls[0]
  }
  if (!keeper?.isConnected) return undefined
  return [keeper, keeper.parentElement]
    .flatMap((where) => [...(where?.querySelectorAll<HTMLElement>('[data-otherwise]') ?? [])])
    .find((one) => one.checkVisibility())
}

const giveBack = () => {
  if (!held) return
  const { area, pressed, row, target } = held
  const isLost = document.activeElement === document.body
  if (target.isConnected) {
    const isDisabled = target.matches(':disabled')
    if (wasDisabled && !isDisabled && isLost) target.focus()
    wasDisabled = isDisabled
    return
  }
  if (!isLost) return release()
  const next = nextOf(held)
  if (next) next.focus()
  // Without its row the arrow keys find the nearest one, see `useLostRows`.
  else if (!row || row.isConnected || !hasRowsLeft()) keepFocus(area)
  // Still the same press, when the row goes only after its buttons. The next row hasn't been pressed.
  hold(pressed && row?.isConnected === true)
}
const observer = new MutationObserver(giveBack)
const hiding = new ResizeObserver(() => {
  if (held?.target.isConnected && !held.target.checkVisibility()) keepFocus(held.area)
})

/** Where a held Enter goes on, as it writes lines. A terminal has a text area too. */
const isMultiline = (target: EventTarget | null) =>
  target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)

/**
 * Keeps the focus when the control that has it is disabled for a while, goes away or is hidden. The part of the window
 * it was in gets it, or what comes in place of that. In what is marked with `data-keep`, a list gives it to its next
 * row, there to `data-next` if it has that, or once it is empty to the `data-otherwise` in or beside it. And a held
 * Enter or Space stays with what it was pressed on, where Enter presses a button and sends a form once.
 */
export const startKeepingFocus = () => {
  document.addEventListener('focusin', ({ target }) => {
    // The same one gets it again after a native dialog, which is part of the press.
    if (held?.target !== target) hold(false)
    hiding.disconnect()
    if (!(target instanceof Element)) return
    hiding.observe(target)
    // A link in a text has no size of its own that could change.
    const area = target.closest('[data-area]')
    if (area) hiding.observe(area)
  })
  // Before what they do. A form can also be sent with a key.
  for (const press of ['click', 'submit']) document.addEventListener(press, () => hold(true), true)
  // A press can move the focus, so a key held down too long would also press, run or write something there.
  let pressedOn: EventTarget | null = null
  document.addEventListener(
    'keydown',
    (event) => {
      const { key, repeat, target } = event
      if (key !== 'Enter' && key !== ' ') return
      if (!repeat) {
        pressedOn = target
        return
      }
      if (target !== pressedOn) event.stopPropagation()
      else if (key === ' ' || isMultiline(target)) return
      event.preventDefault()
    },
    true,
  )
  // To somewhere else, where maybe nothing can have it.
  document.addEventListener('pointerdown', ({ target }) => {
    if (!(target instanceof Node && held?.target.contains(target))) release()
  })
}
