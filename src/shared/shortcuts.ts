export interface KeyPress {
  readonly key: string
  readonly code: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly repeat: boolean
}
type Press = Omit<KeyPress, 'repeat'>

const SIGNS: Readonly<Record<string, string>> = {
  ArrowDown: '↓',
  ArrowUp: '↑',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: '⌫',
  Delete: '⌦',
  Enter: '⏎',
  Tab: '⇥',
  Escape: 'Esc',
  ' ': 'Space',
}
const MARKS: Readonly<Record<string, string>> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
}
/**
 * Which key types a letter depends on the layout. In another script `key` is no such letter, and with ⌥ held it is one
 * that is on no key, or `Dead`.
 */
const keyOf = ({ altKey, code, key }: Press) =>
  (!altKey && /^[a-z\d]$/i.test(key) ? key.toUpperCase() : undefined) ??
  /^(?:Key|Digit)(.)$/.exec(code)?.[1] ??
  (altKey ? MARKS[code] : undefined) ??
  SIGNS[key] ??
  (key.length === 1 ? key.toUpperCase() : key)

/** What was pressed, as a Mac shows it: `⌘⇧F`. Null while keys are only held. */
export const written = (press: Press) => {
  const key = keyOf(press)
  if (/^(?:Meta|Control|Alt|Shift|CapsLock|Fn|Dead|Process|Unidentified)$/.test(key)) return null
  const held = [press.ctrlKey && '⌃', press.metaKey && '⌘', press.shiftKey && '⇧', press.altKey && '⌥']
  return held.filter(Boolean).join('') + key
}

const isMac = globalThis.navigator?.platform?.startsWith('Mac') ?? true

/** Whether `keys` were pressed. Elsewhere than on a Mac, Ctrl stands for ⌘. */
export const isShortcut = (press: Press, keys: string | undefined, mac = isMac) => {
  if (keys === undefined) return false
  const key = keys.replace(/[⌘⇧⌥⌃]/g, '')
  return (
    (mac ? press.metaKey : press.ctrlKey) === keys.includes('⌘') &&
    (!mac || press.ctrlKey === keys.includes('⌃')) &&
    press.shiftKey === keys.includes('⇧') &&
    press.altKey === keys.includes('⌥') &&
    (keyOf(press) === key || press.key === key)
  )
}

const MODIFIERS: Readonly<Record<string, string>> = { '⌃': 'Ctrl', '⌘': 'CmdOrCtrl', '⇧': 'Shift', '⌥': 'Alt' }
const MENU_KEYS: Readonly<Record<string, string>> = { '↓': 'Down', '↑': 'Up', '←': 'Left', '→': 'Right', '+': 'Plus' }
/** As Electron's menus want them. Null when a menu can't show them. */
export const acceleratorOf = (keys: string | undefined) => {
  if (keys === undefined) return null
  const [, held = '', key = ''] = /^([⌃⌘⇧⌥]*)(.+)$/u.exec(keys) ?? []
  const name = MENU_KEYS[key] ?? key
  return /^(?:[!-~]|F\d+|Down|Up|Left|Right|Plus)$/.test(name)
    ? [...[...held].map((sign) => MODIFIERS[sign]), name].join('+')
    : null
}
