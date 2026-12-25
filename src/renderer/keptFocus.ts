import { keepFocus } from './areas.ts'
import { controlsOf } from './arrows.ts'

/** The control with the focus, when it is somewhere marked with `data-keep`, and where it is. */
interface Held {
  readonly target: HTMLElement
  readonly keeper: HTMLElement
  readonly area: HTMLElement | null
  readonly row: HTMLElement | null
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
  const keeper = target?.closest<HTMLElement>('[data-keep]')
  if (!(target instanceof HTMLElement) || !keeper) return
  const li = target.closest('li')
  const row = li && keeper.contains(li) ? li : null
  const list = row?.parentElement ?? null
  const controls = row ? controlsOf(row) : []
  held = {
    target,
    keeper,
    area: keeper.closest<HTMLElement>('[data-area]'),
    row,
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
    const controls = next instanceof HTMLElement ? controlsOf(next) : []
    if (controls.length > 0) return controls.at(-1 - after) ?? controls[0]
  }
  return [keeper, keeper.parentElement]
    .flatMap((where) => [...(where?.querySelectorAll<HTMLElement>('[data-otherwise]') ?? [])])
    .find((one) => one.checkVisibility())
}

const giveBack = () => {
  if (!held) return
  const { area, keeper, pressed, row, target } = held
  const isLost = document.activeElement === document.body
  if (target.isConnected) {
    const isDisabled = target.matches(':disabled')
    if (wasDisabled && !isDisabled && isLost) target.focus()
    wasDisabled = isDisabled
    return
  }
  if (!isLost) return release()
  if (keeper.isConnected) nextOf(held)?.focus()
  else keepFocus(area?.isConnected ? area.localName : 'main')
  // Still the same press, when the row goes only after its buttons. The next row hasn't been pressed.
  hold(pressed && row?.isConnected === true)
}
const observer = new MutationObserver(giveBack)

const areaOf = (element: Element) => element.closest('[data-area]')?.localName ?? 'main'

/**
 * Keeps the focus when the control that has it is disabled for a while or goes away, anywhere in what is marked with
 * `data-keep`. A list gives it to its next row, or once it is empty to the `data-otherwise` in or beside it. When all
 * that is marked goes, the part of the window it was in gets it.
 */
export const startKeepingFocus = () => {
  // A panel that covers the chat, or a window that gets narrow, hides what has the focus without taking it away.
  const hiding = new ResizeObserver(([entry]) => {
    if (entry?.target.isConnected && !entry.target.checkVisibility()) keepFocus(areaOf(entry.target))
  })
  document.addEventListener('focusin', ({ target }) => {
    hiding.disconnect()
    if (target instanceof Element) hiding.observe(target)
    // The same one gets it again after a native dialog, which is part of the press.
    if (held?.target !== target) hold(false)
  })
  // Before what they do. A form can also be sent with a key.
  for (const press of ['click', 'submit']) document.addEventListener(press, () => hold(true), true)
  // A press moves the focus, so a key held down too long would press the next button too.
  document.addEventListener(
    'keydown',
    (event) =>
      event.repeat && event.key === 'Enter' && event.target instanceof HTMLButtonElement && event.preventDefault(),
    true,
  )
  // To somewhere else, where maybe nothing can have it.
  document.addEventListener('pointerdown', ({ target }) => {
    if (!(target instanceof Node && held?.target.contains(target))) release()
  })
}
