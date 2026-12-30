import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { type IBuffer, type ILink, type ITheme, Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Effect, Exit, Stream } from 'effect'
import type { Place } from '../../shared/domain.ts'
import type { TerminalEvent, TerminalId } from '../../shared/rpc/terminal.ts'
import { isShortcut } from '../../shared/shortcuts.ts'
import type { Call } from '../backend.ts'
import { openFile } from '../openFile.ts'
import { pathsIn, placesIn } from './text.ts'

/** Sends a request to the backend. */
export type Run = (request: Call) => Promise<Exit.Exit<unknown, unknown>>

/** One terminal's screen. It lives, and keeps up, until the terminal is closed, whether it is shown or not. */
export interface TerminalView {
  /** Shows it in an element, and fits it to that. Returns what takes it out again. */
  readonly attach: (container: HTMLElement) => () => void
  readonly focus: () => void
  /** As if the user typed it. Line breaks and the like become spaces, so that nothing runs. */
  readonly type: (text: string) => void
  readonly selection: () => string
  readonly clearSelection: () => void
  /**
   * Selects a match in what it printed and shows it: the newest, or with a `step` the one before (-1) or after (1) what
   * is selected. `at` counts from 1.
   */
  readonly find: (query: string, step: 1 | -1 | null) => { readonly at: number; readonly count: number }
  /** What it printed, as far as it can be scrolled back, without colours. */
  readonly output: () => string
  /** Returns what stops that. */
  readonly onSelection: (listener: () => void) => () => void
}

/** The keys that a terminal wants for itself, although the app has a command for them. */
export const OWN_KEYS = '⌘K ⌃- ⌃⇧_'
/** What a Mac's own text fields do, as shells understand it. */
const IN_SHELL = { '⌘←': '\x01', '⌘→': '\x05', '⌘⌫': '\x15', '⌥←': '\x1bb', '⌥→': '\x1bf' }
/**
 * For a program that has the whole screen those are commands: ⌃A in vim adds one to a number in the file. So it gets Home
 * and End, in the form it asked for, and knows ⌥ with the arrows itself.
 */
const fullScreenKeys = (isApplication: boolean) => {
  const start = isApplication ? '\x1bO' : '\x1b['
  return { '⌘←': `${start}H`, '⌘→': `${start}F`, '⌘⌫': '' }
}

/** How a screen answers questions about itself, such as where the cursor is. Of all keys only ⇧F3 looks like it. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminals are controlled by them.
const ANSWER = /^\x1b(?:[P\]]|\[[?>]?[\d;]*\$?[cnRty]|\[[IO]$)/

const RESIZE_DELAY = 60

const COLOURS = 'black red green yellow blue magenta cyan white'.split(' ')
/** xterm only takes plain colours, and the browser only works those out for a real element. */
const readTheme = (): ITheme => {
  const probe = document.body.appendChild(document.createElement('i'))
  const colour = (token: string) => {
    probe.style.color = `var(--${token})`
    return getComputedStyle(probe).color
  }
  const ansi = COLOURS.flatMap((name) => [
    [name, colour(`ansi-${name}`)],
    [`bright${name[0]?.toUpperCase()}${name.slice(1)}`, colour(`ansi-bright-${name}`)],
  ])
  const theme = {
    ...Object.fromEntries(ansi),
    background: colour('bg'),
    foreground: colour('text'),
    cursor: colour('text'),
    cursorAccent: colour('bg'),
    selectionBackground: colour('ansi-selection'),
  }
  probe.remove()
  return theme
}

/** How many rows of a wrapped line to look at on each side: a file without line breaks can be one line of 10,000. */
const WRAPPED_ROWS = 10
/** The text around a row, with what was wrapped, and where each of its characters is. Rows start at 0. */
const lineAt = (terminal: Terminal, row: number) => {
  const buffer = terminal.buffer.active
  let first = row
  while (first > 0 && first > row - WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first--
  let text = ''
  const cells: Array<{ readonly x: number; readonly y: number }> = []
  for (let y = first; y === first || (y <= row + WRAPPED_ROWS && buffer.getLine(y)?.isWrapped); y++) {
    const line = buffer.getLine(y)
    for (let x = 0; x < (line?.length ?? 0); x++) {
      const cell = line?.getCell(x)
      // The second half of a wide character.
      if (!cell || cell.getWidth() === 0) continue
      const characters = cell.getChars() || ' '
      text += characters
      for (let unit = 0; unit < characters.length; unit++) cells.push({ x: x + 1, y: y + 1 })
    }
  }
  return { text, cells }
}

/** What was printed in a row, whether it goes on in the next or not. */
const textOf = (buffer: IBuffer, row: number) => {
  const [line, next] = [buffer.getLine(row), buffer.getLine(row + 1)]
  if (!line || !next?.isWrapped) return line?.translateToString(true) ?? ''
  // A wide character that didn't fit in the last column leaves that empty.
  const last = line.getCell(line.length - 1)
  const hasGap = next.getCell(0)?.getWidth() === 2 && last?.getWidth() === 1 && last.getChars() === ''
  return line.translateToString(false, 0, line.length - (hasGap ? 1 : 0))
}

/** The column of a character in a row: wide ones take two. */
const columnOf = (buffer: IBuffer, { at, row }: { readonly row: number; readonly at: number }) => {
  const line = buffer.getLine(row)
  let column = 0
  for (let left = at; line && column < line.length; column++) {
    const cell = line.getCell(column)
    if (cell?.getWidth() === 0) continue
    if (left <= 0) break
    left -= cell?.getChars().length || 1
  }
  return column
}

const views = new Map<TerminalId, TerminalView>()
const terminals = new Set<Terminal>()
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  for (const { options } of terminals) options.theme = readTheme()
})

/** What a new terminal will probably get. Its first output is then as wide as the window. */
let latestSize: { readonly cols: number; readonly rows: number } | null = null
export const likelySize = () =>
  latestSize ?? {
    cols: Math.floor((innerWidth - 300) / 7.25),
    rows: Math.max(5, Math.floor((innerHeight * 0.35) / 16)),
  }

const makeView = (terminalId: TerminalId, placeOf: () => Place, run: Run): TerminalView => {
  const openLink = (_: MouseEvent, url: string) => void window.open(url)
  const element = document.createElement('div')
  element.className = 'size-full'
  element.dataset.ownKeys = OWN_KEYS
  const terminal = new Terminal({
    fontFamily: 'ui-monospace, Menlo, monospace, "Symbols Nerd Font Mono", "MesloLGS NF", "JetBrainsMono Nerd Font"',
    fontSize: 12,
    lineHeight: 1.2,
    scrollback: 10_000,
    theme: readTheme(),
    // Programs choose colours for a dark or a light background, not for ours.
    minimumContrastRatio: 4.5,
    macOptionClickForcesSelection: true,
    // For the width of characters.
    allowProposedApi: true,
    // Its own asks first with a dialog that has the address. The text may name another one.
    linkHandler: {
      activate: openLink,
      hover: (_, url) => {
        element.title = url
      },
      leave: () => element.removeAttribute('title'),
    },
  })
  // Or else emoji take one column here and two in every program.
  terminal.loadAddon(new Unicode11Addon())
  terminal.unicode.activeVersion = '11'
  const fitting = new FitAddon()
  terminal.loadAddon(fitting)
  terminal.loadAddon(new WebLinksAddon(openLink))
  terminals.add(terminal)
  /** What the screen answers to old output must not reach the program again. What the user types must. */
  let replaying = true

  const fit = () => {
    if (replaying || !element.isConnected || element.clientWidth === 0) return
    fitting.fit()
    latestSize = { cols: terminal.cols, rows: terminal.rows }
  }
  terminal.onResize(({ cols, rows }) => {
    if (!replaying) void run((client) => client('ResizeTerminal', { terminalId, cols, rows }))
  })

  let unsent = ''
  let sending = false
  /** One request after the other, so that keys arrive in order. */
  const send = async () => {
    if (sending) return
    sending = true
    while (unsent !== '') {
      const data = unsent
      unsent = ''
      await run((client) => client('WriteTerminal', { terminalId, data }))
    }
    sending = false
  }
  const write = (data: string) => {
    if (replaying && ANSWER.test(data)) return
    unsent += data
    void send()
  }
  terminal.onData(write)
  // With the sequence that ends a paste in it, the rest of the text would run as commands.
  element.addEventListener(
    'paste',
    (event) => {
      event.preventDefault()
      event.stopPropagation()
      terminal.paste(event.clipboardData?.getData('text/plain').replaceAll('\x1b', '') ?? '')
    },
    true,
  )
  // A program that takes the mouse gets the click, and may have a menu of its own.
  element.addEventListener('contextmenu', (event) => {
    if (terminal.modes.mouseTrackingMode !== 'none') event.preventDefault()
  })
  terminal.attachCustomKeyEventHandler((event) => {
    const known =
      terminal.buffer.active.type === 'normal' ? IN_SHELL : fullScreenKeys(terminal.modes.applicationCursorKeysMode)
    const input = Object.entries(known).find(([keys]) => isShortcut(event, keys))?.[1]
    const clears = isShortcut(event, '⌘K')
    if (input === undefined && !clears) return true
    event.preventDefault()
    if (event.type !== 'keydown') return false
    if (input !== undefined) terminal.input(input)
    else void run((client) => client('ClearTerminal', { terminalId }))
    return false
  })

  terminal.registerLinkProvider({
    provideLinks: (row, found) => {
      const { cells, text } = lineAt(terminal, row - 1)
      const matches = pathsIn(text).slice(0, 50)
      if (matches.length === 0) return found(undefined)
      const locate: Call = (client) =>
        client('LocateFiles', { terminalId, paths: matches.map(({ path }) => path) }).pipe(
          Effect.map((files) =>
            matches.flatMap(({ at, length, line }, index): ReadonlyArray<ILink> => {
              const [path, start, end] = [files[index], cells[at], cells[at + length - 1]]
              if (path == null || !start || !end) return []
              const activate = () => openFile(placeOf(), path, line)
              return [{ range: { start, end }, text: text.slice(at, at + length), activate }]
            }),
          ),
          Effect.tap((links) => Effect.sync(() => found([...links]))),
        )
      void run(locate).then((exit) => Exit.isFailure(exit) && found(undefined))
    },
  })

  const show = (event: TerminalEvent) => {
    switch (event._tag) {
      case 'Restarted':
        replaying = true
        terminal.reset()
        return terminal.resize(event.cols, event.rows)
      case 'Output':
        return new Promise<void>((done) => terminal.write(event.data, done))
      case 'Resized':
        // Otherwise this is where it came from.
        return replaying ? terminal.resize(event.cols, event.rows) : undefined
      case 'Cleared':
        return terminal.clear()
      case 'Live':
        replaying = false
        return fit()
    }
  }
  void run((client) =>
    // The backend waits for us when more than this is on its way.
    client('WatchTerminal', { terminalId }, { streamBufferSize: 1 }).pipe(
      Stream.runForEach((event) => Effect.promise(async () => show(event))),
    ),
  ).then(() => {
    views.delete(terminalId)
    terminals.delete(terminal)
    terminal.dispose()
    element.remove()
  })

  return {
    attach: (container) => {
      container.append(element)
      if (!terminal.element) terminal.open(element)
      fit()
      let timer: ReturnType<typeof setTimeout> | undefined
      const observer = new ResizeObserver(() => {
        clearTimeout(timer)
        timer = setTimeout(fit, RESIZE_DELAY)
      })
      observer.observe(container)
      return () => {
        clearTimeout(timer)
        observer.disconnect()
        element.remove()
      }
    },
    focus: () => terminal.focus(),
    type: (text) => terminal.input(text.replace(/\p{Cc}+/gu, ' ')),
    selection: () => terminal.getSelection(),
    clearSelection: () => terminal.clearSelection(),
    find: (query, step) => {
      const buffer = terminal.buffer.active
      const rows = Array.from({ length: buffer.length }, (_, row) => ({
        text: textOf(buffer, row),
        continues: buffer.getLine(row)?.isWrapped ?? false,
      }))
      const places = placesIn(rows, query)
      // Not remembered: rows move up when the oldest are dropped, and the selection with them.
      const from = terminal.getSelectionPosition()?.start
      const isBefore = ({ start }: (typeof places)[number]) =>
        from !== undefined && (start.row - from.y || columnOf(buffer, start) - from.x) < (step === 1 ? 1 : 0)
      const next = places.findIndex((place) => !isBefore(place))
      const after = next < 0 ? places.length : next
      const index = step === null ? places.length - 1 : step === 1 ? after % places.length : after - 1
      const place = places.at(index)
      if (!place) {
        terminal.clearSelection()
        return { at: 0, count: 0 }
      }
      const { end, start } = place
      const column = columnOf(buffer, start)
      terminal.select(column, start.row, (end.row - start.row) * terminal.cols + columnOf(buffer, end) - column)
      terminal.scrollToLine(Math.max(0, start.row - Math.floor(terminal.rows / 2)))
      return { at: places.indexOf(place) + 1, count: places.length }
    },
    output: () => {
      const buffer = terminal.buffer.normal
      const lines: Array<string> = []
      for (let row = 0; row < buffer.length; row++) {
        const text = textOf(buffer, row)
        if (buffer.getLine(row)?.isWrapped) lines.push((lines.pop() ?? '') + text)
        else lines.push(text)
      }
      return lines.join('\n').trimEnd()
    },
    onSelection: (listener) => {
      const listening = terminal.onSelectionChange(listener)
      return () => listening.dispose()
    },
  }
}

const placesOf = new Map<TerminalId, Place>()
export const viewOf = (terminalId: TerminalId, place: Place, run: Run) => {
  // Its chat may have moved to another project since.
  placesOf.set(terminalId, place)
  const view = views.get(terminalId) ?? makeView(terminalId, () => placesOf.get(terminalId) ?? place, run)
  views.set(terminalId, view)
  return view
}
