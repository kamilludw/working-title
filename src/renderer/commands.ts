import { useEffect, useRef } from 'react'

/** Something the user can do from anywhere, with a shortcut or from the palette. */
export interface AppCommand {
  readonly id: string
  readonly title: string
  /** As a Mac shows it: `⌘⇧F`. Letters are capitals. */
  readonly keys?: string
  /** Not in the palette: it only makes sense as a shortcut. */
  readonly hidden?: boolean
  /** Whether the shortcut is for this command now. If not, whatever has the focus gets it. */
  readonly when?: () => boolean
  readonly run: () => void
}

const registered = new Set<{ current: ReadonlyArray<AppCommand> }>()

/** Offers commands for as long as the component is shown. */
export const useAppCommands = (commands: ReadonlyArray<AppCommand>) => {
  const latest = useRef(commands)
  latest.current = commands
  useEffect(() => {
    registered.add(latest)
    return () => void registered.delete(latest)
  }, [])
}
export const appCommands = () => [...registered].flatMap(({ current }) => current)

const ARROWS: Record<string, string> = { ArrowDown: '↓', ArrowUp: '↑' }
const isMac = navigator.platform.startsWith('Mac')

/** Whether the pressed keys are `keys`. Elsewhere than on a Mac, Ctrl stands for ⌘. */
export const isPressed = (
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  keys: string,
  mac = isMac,
) => {
  const key = keys.replace(/[⌘⇧⌥⌃]/g, '')
  // With ⌥ or ⇧ held, `key` is another character.
  const pressed = /^(?:Key|Digit)(.)$/.exec(event.code)?.[1] ?? ARROWS[event.key] ?? event.key
  return (
    (mac ? event.metaKey : event.ctrlKey) === keys.includes('⌘') &&
    (!mac || event.ctrlKey === keys.includes('⌃')) &&
    event.shiftKey === keys.includes('⇧') &&
    event.altKey === keys.includes('⌥') &&
    (pressed.toUpperCase() === key.toUpperCase() || event.key === key)
  )
}

/** Whether the focus is in something that uses these keys itself, and says so with `data-own-keys="⌘K ⌘F"`. */
const belongsToFocus = (event: KeyboardEvent) => {
  const owner = event.target instanceof Element && event.target.closest<HTMLElement>('[data-own-keys]')
  return owner ? owner.dataset.ownKeys?.split(' ').some((keys) => isPressed(event, keys)) : false
}

/** Runs the command that belongs to a shortcut, wherever the focus is, also in the preview's page. */
export const useShortcuts = () =>
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || belongsToFocus(event)) return
      const command = appCommands().findLast(({ keys, when }) => keys && isPressed(event, keys) && when?.() !== false)
      if (!command) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) command.run()
    }
    window.addEventListener('keydown', onKeyDown, true)
    const forget = window.bridge.preview.onKey((press) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { ...press, cancelable: true })),
    )
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      forget()
    }
  }, [])
