/** What a preview may show: a web page that this computer serves to itself. `.test` never exists on the internet. */
export const isLocalPage = (address: string) => {
  const url = URL.parse(address)
  return (
    url !== null &&
    /^https?:$/.test(url.protocol) &&
    /^(?:localhost|127\.0\.0\.1|\[::1\]|.+\.localhost|.+\.test)$/.test(url.hostname)
  )
}

/** What the user means by `5173`, `:5173/cart`, `localhost:5173` or a whole address. Null when that isn't local. */
export const localAddress = (typed: string) => {
  const text = typed.trim()
  const whole = /^[a-z][a-z\d+.-]*:\/\//i.test(text)
    ? text
    : `http://${/^:?\d+(?:[/?#]|$)/.test(text) ? `localhost:${text.replace(':', '')}` : text}`
  const url = URL.parse(whole)
  if (url === null) return null
  // Servers print these when they listen everywhere.
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost'
  return isLocalPage(url.href) ? url.href : null
}

export const portOf = (address: string) => {
  const url = URL.parse(address)
  return Number(url?.port || (url?.protocol === 'https:' ? 443 : 80))
}

const ARROWS: Record<string, string> = { ArrowDown: '↓', ArrowUp: '↑' }
export interface KeyPress {
  readonly key: string
  readonly code: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly repeat: boolean
}
/** Whether a press is one of `shortcuts`, written as the app's commands have them: `⌘⇧F`. */
export const isShortcut = (press: KeyPress, shortcuts: ReadonlyArray<string>) => {
  const key = /^(?:Key|Digit)(.)$/.exec(press.code)?.[1] ?? ARROWS[press.key] ?? press.key
  const held = [press.metaKey && '⌘', press.ctrlKey && '⌃', press.altKey && '⌥', press.shiftKey && '⇧']
  const inOrder = (keys: string) => [...keys.toUpperCase()].sort().join('')
  const pressed = inOrder(held.filter(Boolean).join('') + key)
  return shortcuts.some((keys) => inOrder(keys) === pressed)
}

export const VIEWPORTS = {
  full: { name: 'Full size', width: null },
  tablet: { name: 'Tablet', width: 768 },
  phone: { name: 'Phone', width: 390 },
} as const
export type Viewport = keyof typeof VIEWPORTS

/** Something in the page's console, or a request that failed. */
export interface Problem {
  readonly kind: 'error' | 'warning' | 'request'
  readonly text: string
  /** In a row. */
  readonly times: number
}

/** How many different problems are kept, and how much of each. */
const PROBLEMS = 100
const PROBLEM_LENGTH = 1_000
export const shorten = (text: unknown, length: number) => {
  const all = String(text)
  return all.length > length ? `${all.slice(0, length)}…` : all
}
export const withProblem = (problems: ReadonlyArray<Problem>, kind: Problem['kind'], said: string) => {
  const text = shorten(said, PROBLEM_LENGTH)
  const last = problems.at(-1)
  return last?.kind === kind && last.text === text
    ? [...problems.slice(0, -1), { ...last, times: last.times + 1 }]
    : [...problems, { kind, text, times: 1 }].slice(-PROBLEMS)
}

export interface PreviewState {
  /** Of the visit that this is about. */
  readonly visit: string
  readonly url: string
  readonly loading: boolean
  /** Whether there is a page to see. */
  readonly shown: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly failure: { readonly _tag: 'NothingListens' } | { readonly _tag: 'Failed'; readonly why: string } | null
  readonly problems: ReadonlyArray<Problem>
}

/** Where the page goes in the window, in the window's own CSS pixels. */
export interface PreviewPlace {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly viewport: Viewport
}

/** An element that the user picked. All of it is the page's word. */
export interface PickedElement {
  readonly url: string
  readonly selector: string
  readonly html: string
  /** Innermost first. Empty when React didn't make it, or doesn't tell. */
  readonly components: ReadonlyArray<string>
  readonly source: string | null
  /** A PNG. */
  readonly image: Uint8Array<ArrayBuffer> | null
}

export type PreviewAction = 'back' | 'forward' | 'reload' | 'devTools' | 'browser' | 'clear' | 'stopPicking' | 'close'
