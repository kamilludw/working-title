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
  /** The shortcut works while a dialog is open too, which it replaces. What is behind a dialog doesn't change. */
  readonly overDialog?: boolean
  readonly run: () => void
}

interface Shortcut extends Pick<AppCommand, 'id' | 'title'> {
  readonly keys: string
}
interface Grouped extends Shortcut {
  readonly group: string
}
const declared: Array<Grouped> = []
/**
 * Commands of a part that isn't always there, by id. The list of shortcuts knows them before that, so it needs no text
 * of its own. `useAppCommands` still has to say what they do.
 */
export const declareCommands = <const Id extends string>(
  group: string,
  commands: Readonly<Record<Id, Omit<Shortcut, 'id'>>>,
) => {
  const all = Object.entries(commands).map(([id, command]) => ({ id, ...(command as Omit<Shortcut, 'id'>) }))
  declared.push(...all.map((command) => ({ ...command, group })))
  return Object.fromEntries(all.map((command) => [command.id, command])) as Record<Id, Shortcut>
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

/** `Chat 1` to `Chat 9` are one line. */
const asRange = (shortcuts: ReadonlyArray<Grouped>) => {
  const isNumbered = ({ keys, title }: Shortcut) => /\d$/.test(keys) && title.endsWith(` ${keys.at(-1)}`)
  const [first, last] = [shortcuts.find(isNumbered), shortcuts.findLast(isNumbered)]
  if (!first || !last || first === last) return shortcuts
  const range = {
    ...first,
    title: `${first.title} to ${last.keys.at(-1)}`,
    keys: `${first.keys}–${last.keys.at(-1)}`,
  }
  return shortcuts.flatMap((one) => (one === first ? [range] : isNumbered(one) ? [] : [one]))
}

/** Every shortcut of the app by where it belongs, also of parts that aren't on screen now. */
export const shortcutGroups = (): ReadonlyArray<{
  readonly name: string
  readonly shortcuts: ReadonlyArray<Shortcut>
}> => {
  const known = new Set(declared.map(({ id }) => id))
  const others = appCommands().flatMap(({ id, keys, title }) =>
    keys === undefined || known.has(id) ? [] : [{ id, keys, title, group: 'App' }],
  )
  const groups = Map.groupBy([...asRange(others), ...declared], ({ group }) => group)
  return [...groups].map(([name, shortcuts]) => ({ name, shortcuts }))
}

const ARROWS: Record<string, string> = { ArrowDown: '↓', ArrowUp: '↑' }
const isMac = navigator.platform.startsWith('Mac')

/** Whether the pressed keys are `keys`. Elsewhere than on a Mac, Ctrl stands for ⌘. */
export const isPressed = (
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  keys: string,
  mac = isMac,
) => {
  const key = keys.replace(/[⌘⇧⌥⌃]/g, '')
  // Which key types a letter depends on the layout. With ⌥ held, or in another script, `key` is another character.
  const typed = !event.altKey && /^[a-z\d]$/i.test(event.key) ? event.key : undefined
  const pressed = typed ?? /^(?:Key|Digit)(.)$/.exec(event.code)?.[1] ?? ARROWS[event.key] ?? event.key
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
      if (event.repeat || (!command.overDialog && document.querySelector('dialog[open]'))) return
      command.run()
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
