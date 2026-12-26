import {
  type BrowserWindow,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  type MenuItemConstructorOptions,
  screen,
} from 'electron'
import type { ThreadId } from '../shared/domain.ts'
import type { QuickAskKeys } from '../shared/general.ts'

const ACCELERATORS: Record<QuickAskKeys, string> = {
  '⌥Space': 'Alt+Space',
  '⌥⇧Space': 'Alt+Shift+Space',
  '⌘⇧Space': 'Cmd+Shift+Space',
}
const SIZE = { width: 600, height: 156 }

/** The small window over everything that starts a chat, and the shortcut for it that works in every app. */
export const makeQuickAsk = (app: {
  /** Opens a window with the page, in the same sandbox as the main one. */
  readonly makeWindow: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow
  /** Whether the page in a window of `makeWindow` sent it. */
  readonly isFrom: (event: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow | null) => boolean
  /** Without the backend, the main window says so. */
  readonly isWorking: () => boolean
  readonly showWindow: () => void
  readonly openThread: (id: ThreadId) => void
  readonly isQuitting: () => boolean
  readonly zoom: () => number
  readonly log: (line: string) => void
}) => {
  let window: BrowserWindow | null = null
  let shortcut: QuickAskKeys | null = null

  const make = () => {
    const made = app.makeWindow({
      ...SIZE,
      show: false,
      // Takes the keyboard without bringing the rest of the app forward, so the user is back where they were after it.
      type: 'panel',
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
    })
    // Or macOS would hide the Dock icon for a moment.
    made.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    made.on('close', (event) => {
      if (app.isQuitting()) return
      event.preventDefault()
      made.hide()
    })
    made.on('closed', () => {
      window = null
    })
    return made
  }
  const show = () => {
    // It could do nothing any more.
    if (app.isQuitting()) return
    if (!app.isWorking()) return app.showWindow()
    if (window?.webContents.isCrashed()) window.webContents.reload()
    window ??= make()
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    // The page has the zoom of the main window's.
    const [width, height] = [Math.round(SIZE.width * app.zoom()), Math.round(SIZE.height * app.zoom())]
    window.setBounds({
      width,
      height,
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + workArea.height / 5),
    })
    window.show()
  }
  const isOurs = (event: IpcMainEvent | IpcMainInvokeEvent) => app.isFrom(event, window)

  ipcMain.handle('quick-ask-close', (event) => {
    if (isOurs(event)) window?.hide()
  })
  ipcMain.handle('quick-ask-open', (event, id: ThreadId) => {
    if (!isOurs(event)) return
    window?.hide()
    app.openThread(id)
  })

  return {
    isOurs,
    /** Its page belongs to a backend that is gone. What was typed is kept. */
    reset: () => window?.destroy(),
    shortcut: () => shortcut,
    menuItem: (): MenuItemConstructorOptions => ({
      label: 'Quick Ask…',
      click: show,
      ...(shortcut !== null && { accelerator: ACCELERATORS[shortcut] }),
    }),
    /** Null for none. */
    setShortcut: (keys: QuickAskKeys | null) => {
      if (shortcut !== null) globalShortcut.unregister(ACCELERATORS[shortcut])
      const toggle = () => (window?.isFocused() ? window.hide() : show())
      shortcut = keys
      if (keys !== null && !globalShortcut.register(ACCELERATORS[keys], toggle))
        app.log(`macOS refused the shortcut ${keys}`)
    },
  }
}
