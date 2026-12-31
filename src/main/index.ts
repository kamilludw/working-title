import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  ClipboardItem,
  clipboard,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  MessageChannelMain,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  Tray,
  type UtilityProcess,
  utilityProcess,
  type WebContents,
} from 'electron'
import type { DesktopReply, DesktopRequest } from '../backend/Desktop.ts'
import type { Bridge, Removal, RemovedWorktree } from '../preload/index.ts'
import { THEMES } from '../shared/appearance.ts'
import { VERSION } from '../shared/build.ts'
import { type Shortcuts, shortcutsWith } from '../shared/commands.ts'
import type { ThreadId } from '../shared/domain.ts'
import { type General, QUICK_ASK_KEYS } from '../shared/general.ts'
import { DISK_FULL, fullTitle, PAGE_GONE, shorten, type ToMain } from '../shared/host.ts'
import { appendToLog, logFileIn } from '../shared/logFile.ts'
import { fileNameFor } from '../shared/markdown.ts'
import { ITEM_ACTIONS, type ItemAction } from '../shared/menu.ts'
import { hasNoRoom } from '../shared/room.ts'
import { isPage } from '../shared/rpc/files.ts'
import { acceleratorOf } from '../shared/shortcuts.ts'
import { IN_MENU, makeAttention } from './attention.ts'
import { chargeIn, makeAwake } from './awake.ts'
import { type GitQuestion, wordsFor } from './gitQuestions.ts'
import icon from './icon.png?asset'
import { makeQuickAsk } from './quickAsk.ts'
import { makeQuit } from './quit.ts'
import { type Clicked, isOutside, textMenuOf } from './textMenu.ts'
import { trayOf } from './tray.ts'
import trayIcon from './trayIcon.png?asset'
import trayIconDot from './trayIconDot.png?asset'
import trayIconWork from './trayIconWork.png?asset'
import trayIconWorkDot from './trayIconWorkDot.png?asset'
import { makeWindowState } from './windowState.ts'

const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const ORIGIN = 'app://ui'
const RENDERER_DIR = join(import.meta.dirname, '../renderer')
const PAGE = DEV_URL ?? `${ORIGIN}/index.html`
const QUICK_PAGE = `${DEV_URL ?? ORIGIN}/quick.html`
const IS_FAKE = !app.isPackaged && process.env.HEARTHSIDE_DRIVER === 'fake'
// Before anything asks for that folder: the fake agent would answer in the user's own chats and run their schedules.
if (IS_FAKE && !app.commandLine.hasSwitch('user-data-dir')) {
  const folder = `${app.getPath('userData')}-fake`
  mkdirSync(folder, { recursive: true })
  app.setPath('userData', folder)
}
const LOG_FILE = logFileIn(app.getPath('userData'))
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'"

/** After this long without a touch nobody is at the Mac, in seconds. */
const AWAY = 120

const windowState = makeWindowState()
let window: BrowserWindow | null = null
/** Kept here, or it would disappear from the menu bar. */
let tray: Tray | null = null
let backend: UtilityProcess | null = null
/** Whether the window left full screen only to be hidden. */
let wasFullScreen = false
let quitting = false
/** Only then may the app go: a second ⌘Q meanwhile would leave programs behind that the backend is ending. */
let isBackendDown = false
const crashes: Array<number> = []
/** The same of the page. */
const pageCrashes: Array<number> = []
/** Whether that is why the backend is gone. */
let diskFull = false

/** In the browser, also where macOS opens such files in an editor. */
const openPage = async (path: string) => {
  const browser = await app.getApplicationInfoForProtocol('https://')
  return new Promise<string>((resolve) => {
    // Without the app's variables, which the browser would start with.
    execFile('/usr/bin/open', ['-a', browser.path, path], { env: {} }, (error, _, said) =>
      resolve(error ? said.trim() || error.message : ''),
    )
  })
}

/** Each resolves to what went wrong, or an empty text. */
const DESKTOP: Readonly<Record<DesktopRequest['action'], (path: string) => Promise<string>>> = {
  trash: async (path) => {
    await shell.trashItem(path)
    return ''
  },
  reveal: async (path) => {
    shell.showItemInFolder(path)
    return ''
  },
  open: (path) => (isPage(path) ? openPage(path) : shell.openPath(path)),
}

const startBackend = () => {
  const child = utilityProcess.fork(
    join(import.meta.dirname, 'backend.js'),
    [app.getPath('userData'), ...(IS_FAKE ? ['fake'] : [])],
    {
      serviceName: 'Hearthside backend',
      stdio: 'inherit',
    },
  )
  backend = child
  appendToLog(LOG_FILE, `started ${VERSION}`)
  child.on('message', async (message: DesktopRequest | ToMain) => {
    if ('_tag' in message) return attention.receive(message)
    const { action, id, path } = message
    const error = await DESKTOP[action](path).then(
      (error) => error || null,
      (error: Error) => error.message,
    )
    child.postMessage({ id, error } satisfies DesktopReply)
  })
  child.on('exit', (code) => {
    backend = null
    diskFull = code === DISK_FULL
    attention.reset()
    if (quitting) return
    appendToLog(LOG_FILE, `stopped with code ${code}`)
    quickAsk.reset()
    const now = Date.now()
    crashes.push(now)
    // Nobody is there to press Restart, and schedules and queued messages count on it.
    if (isHidden() && crashes.filter((at) => at > now - 60_000).length < 3) return restartBackend()
    window?.webContents.send('backend-stopped', diskFull)
    if (!window?.isFocused()) attention.tellStopped(diskFull)
  })
}
const restartBackend = () => {
  if (!backend) startBackend()
  // A fresh page is the simplest way to drop every request that was waiting on the old process.
  window?.webContents.reload()
}

/** Lets agents shut down cleanly, but never holds up quitting for long. */
const stopBackend = () =>
  new Promise<void>((resolve) => {
    if (!backend) return resolve()
    const timer = setTimeout(resolve, 8_000)
    backend.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    backend.postMessage('shutdown')
  })

const isFrom = (event: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow | null, page: string) =>
  event.senderFrame !== null &&
  event.senderFrame === window?.webContents.mainFrame &&
  event.senderFrame.url.startsWith(page)
const isOurs = (event: IpcMainEvent | IpcMainInvokeEvent) => isFrom(event, window, PAGE)

/** The user's, as soon as the page has read them. */
let shortcuts = shortcutsWith({})
ipcMain.on('shortcuts', (event, next: Shortcuts) => {
  if (!isOurs(event) || !Object.values(next).every((keys) => typeof keys === 'string')) return
  const before = shortcuts.settings
  shortcuts = next
  // A menu that is made again closes when it is open.
  if (before !== next.settings) addMenu()
})

const serveRenderer = async (request: Request) => {
  const { host, pathname } = new URL(request.url)
  const file = normalize(join(RENDERER_DIR, decodeURIComponent(pathname)))
  const type = MIME[extname(file)]
  if (host !== 'ui' || !type || !file.startsWith(RENDERER_DIR + sep)) return new Response(null, { status: 404 })
  const body = await readFile(file).catch(() => null)
  return body === null
    ? new Response(null, { status: 404 })
    : new Response(body, { headers: { 'content-type': type, 'content-security-policy': CSP } })
}

const isHidden = () => window !== null && !window.isVisible() && !window.isMinimized()

/** Leaves only the icon in the menu bar. */
const hideWindow = (closing: BrowserWindow) => {
  closing.hide()
  app.dock?.hide()
  // Electron ignores that within a second of showing the icon.
  setTimeout(() => isHidden() && app.dock?.hide(), 1_100)
}

const showWindow = () => {
  // It could do nothing any more.
  if (quitting) return
  quit.callOff()
  if (window?.isMinimized()) window.restore()
  if (window) {
    if (window.webContents.isCrashed()) window.webContents.reload()
    // Without this, macOS moves the focus from where it was to the first button.
    window.webContents.focus()
    const goesBack = wasFullScreen && isHidden()
    window.show()
    if (goesBack) {
      wasFullScreen = false
      window.setFullScreen(true)
    }
  } else openWindow()
  void Promise.resolve(app.dock?.isVisible() ? undefined : app.dock?.show()).then(() => {
    // Closed again before the Dock icon was there: focusing would bring the window back.
    if (isHidden()) return
    // Hiding the Dock icon may have brought Electron's own back.
    app.dock?.setIcon(icon)
    showState()
    app.focus({ steal: true })
    window?.focus()
  })
}

const showPage = (
  channel: 'open-folder' | 'open-overview' | 'open-settings' | 'open-thread',
  ...args: ReadonlyArray<string>
) => {
  showWindow()
  const page = window?.webContents
  // A page that has yet to load would miss it.
  if (page?.isLoading() || page?.isCrashed()) page.once('did-finish-load', () => page.send(channel, ...args))
  else page?.send(channel, ...args)
}
const showSettings = () => showPage('open-settings')
const settingsItem = (): MenuItemConstructorOptions => {
  const accelerator = acceleratorOf(shortcuts.settings)
  return { label: 'Settings…', click: showSettings, ...(accelerator !== null && { accelerator }) }
}

let trayState = trayOf([], null)
/** On the Dock icon and the one in the menu bar. */
const showState = () => {
  app.dock?.setBadge(trayState.waiting === 0 ? '' : String(trayState.waiting))
  tray?.setImage(trayImage())
  tray?.setToolTip(trayState.tip)
}
const awake = makeAwake({
  // The screen still turns off.
  hold: () => powerSaveBlocker.start('prevent-app-suspension'),
  letGo: (id) => powerSaveBlocker.stop(id),
  isOnBattery: () => powerMonitor.isOnBatteryPower(),
  charge: () =>
    new Promise((resolve) =>
      execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 5_000 }, (error, said) =>
        resolve(error ? null : chargeIn(said)),
      ),
    ),
  warn: (chats, charge) => attention.tellSleepy(chats, charge),
  calm: () => attention.withdrawSleepy(),
})
const attention = makeAttention({
  openThread: (id: ThreadId) => showPage('open-thread', id),
  showAll: () => showPage('open-overview'),
  showWindow: () => showWindow(),
  answer: (answer) => backend?.postMessage(answer),
  onTray: (next) => {
    trayState = next
    showState()
  },
  onToDo: awake.setToDo,
  onTurns: (chats) => quit.setChats(chats),
})
const quit = makeQuit({
  ask: async (chats) => {
    const one = chats.length === 1
    const more = chats.length - IN_MENU
    const names = chats
      .slice(0, IN_MENU)
      .map(({ needsYou, project, title }) => fullTitle(project, shorten(title, 60)) + (needsYou ? ' (needs you)' : ''))
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      message: one ? '1 chat isn’t done yet' : `${chats.length} chats aren’t done yet`,
      detail: `${[...names, ...(more > 0 ? [`${more} more…`] : [])].join('\n')}\n\nQuit When Done closes the window. Opening it again calls that off.`,
      buttons: ['Quit When Done', 'Cancel', 'Quit Now'],
      defaultId: 0,
      cancelId: 1,
    }
    // On a window that is out of sight nobody could answer it.
    const parent = window?.isVisible() && !window.isMinimized() ? window : null
    app.focus({ steal: true })
    const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
    return (['whenDone', 'cancel', 'now'] as const)[response] ?? 'cancel'
  },
  closeWindow: () => window?.close(),
  leave: () => {
    quitting = true
    attention.reset()
    // Hiding a full screen window leaves a black screen behind.
    for (const open of BrowserWindow.getAllWindows()) if (!open.isFullScreen()) open.hide()
    void stopBackend().then(() => {
      isBackendDown = true
      app.quit()
    })
  },
})
const quickAsk = makeQuickAsk({
  makeWindow: (options) => makeWindow(QUICK_PAGE, options),
  isFrom: (event, window) => isFrom(event, window, QUICK_PAGE),
  isWorking: () => backend !== null,
  showWindow: () => showWindow(),
  openThread: (id) => showPage('open-thread', id),
  isQuitting: () => quitting,
  zoom: windowState.size,
  log: (line) => appendToLog(LOG_FILE, line),
})

const trayImage = () => {
  const [plain, dot] = trayState.burns ? [trayIconWork, trayIconWorkDot] : [trayIcon, trayIconDot]
  const image = nativeImage.createFromBuffer(readFileSync(trayState.waiting === 0 ? plain : dot), { scaleFactor: 2 })
  // Black or white, as the menu bar needs.
  image.setTemplateImage(true)
  return image
}
const addTray = () => {
  tray = new Tray(trayImage())
  tray.setToolTip(trayState.tip)
  tray.on('click', showWindow)
  tray.on('right-click', () => {
    const waitsFor = quit.waitsFor()
    tray?.popUpContextMenu(
      Menu.buildFromTemplate([
        ...(waitsFor === null
          ? []
          : [
              { label: `Quits when ${waitsFor === 1 ? '1 chat is' : `${waitsFor} chats are`} done`, enabled: false },
              { type: 'separator' } as const,
            ]),
        ...attention.menu(),
        { label: 'Open', click: showWindow },
        quickAsk.menuItem(),
        settingsItem(),
        { type: 'separator' },
        {
          label: 'Close Window',
          accelerator: 'Cmd+W',
          enabled: window !== null && !isHidden(),
          click: () => window?.close(),
        },
        { label: waitsFor === null ? 'Quit' : 'Quit Now', accelerator: 'Cmd+Q', click: () => app.quit() },
      ]),
    )
  })
}

const zoom = (by: -1 | 0 | 1) => window && windowState.zoom(window, by)

/** Electron's own menu, with Settings, and sizes that are remembered. */
const addMenu = () =>
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin'
        ? [
            {
              label: app.name,
              submenu: [
                { role: 'about' },
                { type: 'separator' },
                settingsItem(),
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' },
              ],
            } satisfies MenuItemConstructorOptions,
            { role: 'fileMenu' } as const,
          ]
        : [
            {
              label: 'File',
              submenu: [settingsItem(), { type: 'separator' }, { role: 'quit' }],
            } satisfies MenuItemConstructorOptions,
          ]),
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => zoom(1) },
          // Without ⇧, which most keyboards need for a plus.
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', visible: false, click: () => zoom(1) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-1) },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ]),
  )

/** A terminal's hidden text field and a file that is only to read look like any other text field from here. */
const ABOUT_FOCUS = `(() => {
  const selection = getSelection()
  const at = selection.rangeCount > 0 ? selection.getRangeAt(0).startContainer : null
  return {
    isTerminal: document.activeElement?.matches('.xterm-helper-textarea') === true,
    isReadOnly: document.activeElement?.matches('[aria-readonly=true]') === true,
    isInChat: (at instanceof Element ? at : at?.parentElement)?.closest('[role=log]') != null,
  }
})()`
/** What a right-click offers to do with text. */
const textItems = async (contents: WebContents, clicked: Omit<Clicked, 'isInChat' | 'isTerminal'>) => {
  const { isInChat, isReadOnly, isTerminal } = await contents.executeJavaScript(ABOUT_FOCUS)
  return textMenuOf(
    { ...clicked, isEditable: clicked.isEditable && !isReadOnly, isTerminal, isInChat },
    // Not Electron's roles: they act on the main window when Quick ask was clicked.
    {
      cut: () => contents.cut(),
      copy: () => contents.copy(),
      paste: () => contents.paste(),
      selectAll: () => contents.selectAll(),
      quote: () => contents.send('quote'),
      replaceMisspelling: (word) => contents.replaceMisspelling(word),
      learnSpelling: (word) => contents.session.addWordToSpellCheckerDictionary(word),
      openLink: (url) => void shell.openExternal(url),
      copyLink: (url) => clipboard.writeText(url),
      lookUp: process.platform === 'darwin' ? () => contents.showDefinitionForSelection() : null,
    },
    acceleratorOf(shortcuts['send-selection']),
  )
}

/** Every window has the same sandbox and preload, and never leaves its page. */
const makeWindow = (page: string, options: BrowserWindowConstructorOptions) => {
  const made = new BrowserWindow({
    ...options,
    backgroundColor: windowState.background(),
    icon,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  })
  // Agent output can contain any link: web and mail links open in the user's own apps, everything else is blocked.
  made.webContents.setWindowOpenHandler(({ url }) => {
    if (isOutside(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  made.webContents.on('will-navigate', (event) => {
    if (!event.url.startsWith(page)) event.preventDefault()
  })
  // Not where the page shows a menu of its own, as Electron doesn't tell of those.
  made.webContents.on('context-menu', async (_, clicked) => {
    const items = await textItems(made.webContents, clicked)
    if (items.length > 0 && !made.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: made })
  })
  void made.loadURL(page)
  return made
}

const openWindow = () => {
  const opened = makeWindow(PAGE, {
    width: 1100,
    height: 760,
    ...windowState.options(),
    titleBarStyle: 'hiddenInset',
  })
  window = opened
  windowState.track(opened, () => quitting || wasFullScreen)
  opened.on('focus', attention.withdrawStopped)
  opened.on('close', (event) => {
    if (quitting || process.platform !== 'darwin') return
    // Only hidden, so that unsent messages stay.
    event.preventDefault()
    if (!opened.isFullScreen()) return hideWindow(opened)
    // Hiding a full screen window leaves a black screen behind.
    wasFullScreen = true
    opened.once('leave-full-screen', () => hideWindow(opened))
    opened.setFullScreen(false)
  })
  opened.webContents.on('render-process-gone', (_, { reason }) => {
    backend?.postMessage(PAGE_GONE)
    if (quitting || reason === 'clean-exit') return
    appendToLog(LOG_FILE, `page stopped: ${reason}`)
    const now = Date.now()
    pageCrashes.push(now)
    // `showWindow` brings back a closed one, and one that keeps crashing. After ⌘H, ⌘Tab shows the window without it.
    if ((isHidden() && !app.isHidden()) || pageCrashes.filter((at) => at > now - 60_000).length > 3) return
    // Not while Electron still tells of it.
    setImmediate(() => {
      if (!opened.isDestroyed() && opened.webContents.isCrashed()) opened.webContents.reload()
    })
  })
  const tellFullScreen = () => opened.webContents.send('full-screen', opened.isFullScreen())
  opened.on('enter-full-screen', tellFullScreen)
  opened.on('leave-full-screen', tellFullScreen)
  opened.webContents.on('did-finish-load', tellFullScreen)
  let hasLeft = false
  const lookForUser = () => {
    const isAway = ['idle', 'locked'].includes(powerMonitor.getSystemIdleState(AWAY))
    if (isAway === hasLeft) return
    hasLeft = isAway
    // Whole seconds: rather a little too early, or what ended just after the last touch would never be told.
    const leftAt = isAway ? Date.now() - (powerMonitor.getSystemIdleTime() + 1) * 1000 : null
    opened.webContents.send('left', leftAt)
  }
  const looking = setInterval(lookForUser, 5_000)
  // A page that begins anew takes it that somebody is there.
  opened.webContents.on('did-finish-load', () => {
    hasLeft = false
  })
  opened.on('closed', () => {
    clearInterval(looking)
    window = null
  })
}

ipcMain.on('connect', (event) => {
  if (!isOurs(event) && !quickAsk.isOurs(event)) return
  if (!backend) return event.sender.send('backend-stopped', diskFull)
  const { port1, port2 } = new MessageChannelMain()
  backend.postMessage('connect', [port1])
  event.sender.postMessage('port', null, [port2])
})

ipcMain.handle('pick-folder', async (event) => {
  if (!isOurs(event) || !window) return null
  const { filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
  const [folder] = filePaths
  return folder && (await askTrust(window, folder)) ? folder : null
})
ipcMain.handle('trust-folder', (event, folder: string) => isOurs(event) && window !== null && askTrust(window, folder))

const askTrust = async (window: BrowserWindow, folder: string) => {
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: 'Do you trust the files in this folder?',
    detail: `${folder}\n\nAgents will read and change files here, and may run commands and settings the folder contains.`,
    buttons: ['Trust Folder', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  })
  return response === 0
}

ipcMain.handle('confirm-delete', async (event, name: string, path: string, unsaved: number) => {
  if (!isOurs(event) || !window) return false
  const lost = unsaved > 0 ? `\n\nUnsaved changes in ${count(unsaved, 'file')} are lost.` : ''
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Delete the project “${name}”?`,
    detail: `This deletes all its chats, schedules and templates for good, and stops any chats that are working. The folder stays as it is:\n${path}${lost}`,
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

const count = (number: number, one: string, more = `${one}s`) => `${number} ${number === 1 ? one : more}`

/** Null when the user keeps them, or else whether their merged branches go too. */
ipcMain.handle(
  'confirm-remove-worktrees',
  async (event, worktrees: ReadonlyArray<RemovedWorktree>, removal: Removal) => {
    const [first] = worktrees
    if (!isOurs(event) || !window || !first) return null
    const sum = (of: Exclude<keyof RemovedWorktree, 'name' | 'mergedBranch' | 'ignored'>) =>
      worktrees.reduce((all, worktree) => all + worktree[of], 0)
    const [files, commits, chats, followUps] = [sum('files'), sum('commits'), sum('chats'), sum('followUps')]
    const [repositories, terminals, timers] = [sum('repositories'), sum('terminals'), sum('timers')]
    const [lookouts, unsaved] = [sum('lookouts'), sum('unsaved')]
    const lost = [
      ...(files > 0 ? [count(files, 'changed file')] : []),
      ...(unsaved > 0 ? [`${count(unsaved, 'file')} with unsaved text`] : []),
      ...(commits > 0 ? [`${count(commits, 'commit')} that no branch has`] : []),
      ...(repositories > 0 ? [`${count(repositories, 'repository', 'repositories')} inside, commits and all`] : []),
    ].join(' and ')
    const merged = worktrees.flatMap(({ mergedBranch }) => mergedBranch ?? [])
    const [many, isOwn] = [worktrees.length > 1, worktrees.some(({ ignored }) => ignored !== '')]
    // Those that have something of their own first, so that it is in sight.
    const shown = worktrees
      .toSorted((a, b) => Number(b.ignored !== '') - Number(a.ignored !== ''))
      .slice(0, 20)
      .map(({ ignored, name }) => (ignored === '' ? name : `${name}, only here: ${ignored}`))
    const finishing = removal._tag === 'Finish' ? removal.title : null
    const isClearing = removal._tag === 'ClearAway'
    const remove = { Remove: 'Remove', Finish: 'Finish', ClearAway: 'Clear Away' }[removal._tag]
    const which = worktrees.length === 1 ? `the worktree “${first.name}”` : `${worktrees.length} worktrees`
    const { checkboxChecked, response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message:
        finishing !== null ? `Finish “${finishing}”?` : isClearing ? `Clear away ${which} now?` : `Remove ${which}?`,
      detail: [
        ...(finishing === null ? [] : [`This archives the chat and removes its worktree “${first.name}”.`]),
        ...(worktrees.length === 1 ? [] : [shown.join('\n')]),
        ...(worktrees.length > shown.length
          ? [`And ${worktrees.length - shown.length} more${isClearing ? '' : ' that you ticked'}.`]
          : []),
        ...(lost === '' ? [] : [`You lose ${lost}. This can’t be undone.`]),
        ...(chats === 0
          ? []
          : [
              isClearing
                ? `${count(chats, 'chat')} there will be archived.`
                : finishing === null
                  ? `${count(chats, 'chat works', 'chats work')} there and will need another folder.`
                  : `${count(chats, 'archived chat')} worked there too and will need another folder.`,
            ]),
        ...(followUps === 0 ? [] : [`${count(followUps, 'follow-up')} can’t be sent until then.`]),
        ...(lookouts === 0
          ? []
          : [`${count(lookouts, 'chat keeps', 'chats keep')} an eye on something, and can’t look until then.`]),
        ...(timers === 0 ? [] : [`${count(timers, 'timer')} that an agent has set will end.`]),
        ...(terminals === 0 ? [] : [`${count(terminals, 'terminal')} there will be closed.`]),
        `${isOwn ? 'Ignored files go too.' : 'Ignored files, such as node_modules, go too.'}${isClearing ? ' Branches stay. From now on this happens once a day, without a question.' : finishing === null ? ' Branches stay unless you tick them.' : merged.length === 0 ? ' The branch stays.' : ''}${isOwn && !many ? ` Only here: ${first.ignored}` : ''}`,
      ].join('\n\n'),
      ...(merged.length > 0 && {
        checkboxLabel:
          merged.length === 1 ? `Delete the merged branch ${merged[0]}` : `Delete the ${merged.length} merged branches`,
        checkboxChecked: finishing !== null,
      }),
      buttons: [lost === '' ? remove : `Lose Them and ${remove}`, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    })
    return response === 0 ? { deleteBranches: checkboxChecked } : null
  },
)

ipcMain.handle('confirm-remove-account', async (event, name: string) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Remove the account “${name}”?`,
    detail: 'This signs it out here and deletes its settings and conversations. Your chats stay.',
    buttons: ['Remove', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-delete-for-good', async (event, what: string, name: string) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Delete the ${what} “${name}”?`,
    detail: 'It can’t be brought back.',
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-discard', async (event, path: string, untracked: boolean) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: untracked ? 'Move this file to the Trash?' : 'Discard the changes to this file?',
    detail: untracked ? path : `${path}\n\nThey can’t be brought back.`,
    buttons: [untracked ? 'Move to Trash' : 'Discard', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-drop-stash', async (event, name: string) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: 'Drop this stash?',
    detail: `${name}\n\nIts changes can’t be brought back.`,
    buttons: ['Drop', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-abort', async (event, operation: string) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Abort the ${operation}?`,
    detail:
      'Everything goes back to how it was before. What was solved so far can’t be brought back. Changes to other files that would be lost go to the stashes.',
    buttons: ['Abort', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-git', async (event, question: GitQuestion) => {
  if (!isOurs(event) || !window) return false
  const { button, ...text } = wordsFor(question)
  const buttons = [button, 'Cancel']
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    ...text,
    buttons,
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-reset', async (event) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: 'Use the saved reset now?',
    detail: 'This can’t be undone, and it moves your next reset.',
    buttons: ['Use It', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-merge', async (event, merge: Parameters<Bridge['confirmMerge']>[0]) => {
  if (!isOurs(event) || !window) return false
  const { auto, into, notInIt, number, title } = merge
  const later = auto ? 'GitHub merges it by itself once checks and reviews allow it.' : null
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: `Merge #${number} into ${into}?`,
    detail: [title, notInIt && `${notInIt}.`, later].filter(Boolean).join('\n\n'),
    buttons: ['Merge', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('confirm-stop', async (event, program: string) => {
  if (!isOurs(event) || !window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: `Stop “${program}”?`,
    detail: 'It is still running in this terminal.',
    buttons: ['Stop', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  })
  return response === 0
})

ipcMain.handle('restart-backend', (event) => {
  if (isOurs(event)) restartBackend()
})
ipcMain.handle('show-log', (event) => {
  if (isOurs(event)) shell.showItemInFolder(LOG_FILE)
})

const general = (): General => {
  const { openAtLogin, status } = app.getLoginItemSettings()
  return {
    quickAsk: quickAsk.shortcut(),
    theme: windowState.theme(),
    stayAwake: windowState.stayAwake(),
    // Otherwise it would be Electron itself that opens.
    openAtLogin: !app.isPackaged ? null : status === 'requires-approval' ? 'needsApproval' : openAtLogin ? 'on' : 'off',
  }
}
ipcMain.handle('notifications-refused', (event) => isOurs(event) && attention.isRefused())
ipcMain.handle('general', (event) => (isOurs(event) ? general() : null))
ipcMain.handle('set-quick-ask', (event, wanted: unknown) => {
  if (!isOurs(event)) return null
  const keys = QUICK_ASK_KEYS.find((known) => known === wanted) ?? null
  quickAsk.setShortcut(keys)
  windowState.setQuickAsk(keys)
  return general()
})
ipcMain.handle('set-theme', (event, wanted: unknown) => {
  if (!isOurs(event)) return null
  windowState.setTheme(THEMES.find((known) => known === wanted) ?? 'system')
  return general()
})
ipcMain.handle('set-stay-awake', (event, on: boolean) => {
  if (!isOurs(event)) return null
  windowState.setStayAwake(on === true)
  awake.setOn(on === true)
  return general()
})
ipcMain.handle('set-open-at-login', (event, on: boolean) => {
  if (!isOurs(event)) return null
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: on === true })
  return general()
})

ipcMain.on('flush-storage', (event) => {
  if (isOurs(event) || quickAsk.isOurs(event)) session.defaultSession.flushStorageData()
})

ipcMain.handle('copy', async (event, text: string, html: string | null) => {
  if (!isOurs(event)) return
  if (html === null) await clipboard.writeText(text)
  // Some apps would take it for Latin-1 without being told.
  else await clipboard.write([new ClipboardItem({ 'text/plain': text, 'text/html': `<meta charset="utf-8">${html}` })])
})

ipcMain.handle('save-markdown', async (event, name: string, text: string) => {
  if (!isOurs(event) || !window) return false
  const { filePath } = await dialog.showSaveDialog(window, {
    defaultPath: fileNameFor(name),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  })
  if (!filePath) return false
  try {
    await writeFile(filePath, text)
    return true
  } catch (error) {
    dialog.showErrorBox('Not saved', (error as Error).message)
    return false
  }
})

ipcMain.handle('read-clipboard', (event) => (isOurs(event) ? clipboard.readText() : ''))

ipcMain.handle('open-folder', async (event, path: string) => {
  if (!isOurs(event)) return null
  const folder = await realpath(path).catch(() => null)
  if (folder === null || !(await stat(folder)).isDirectory()) return `${path} is not there any more.`
  // An app is a folder too, and opening it would run it.
  if (extname(folder).toLowerCase() === '.app') {
    shell.showItemInFolder(folder)
    return null
  }
  return (await shell.openPath(folder)) || null
})

/** In a page's own pixels. */
interface Point {
  readonly x: number
  readonly y: number
}
const inWindow = ({ x, y }: Point, { webContents }: BrowserWindow) => ({
  x: Math.round(x * webContents.getZoomFactor()),
  y: Math.round(y * webContents.getZoomFactor()),
})

/** Resolves to what was chosen, or null. */
const choose = <A>(
  parent: BrowserWindow,
  at: Point,
  choices: ReadonlyArray<A>,
  label: (choice: A) => string,
  before: ReadonlyArray<MenuItemConstructorOptions> = [],
) =>
  new Promise<A | null>((resolve) => {
    const items = choices.map((choice) => ({ label: label(choice), click: () => resolve(choice) }))
    Menu.buildFromTemplate([...before, ...items]).popup({
      window: parent,
      ...inWindow(at, parent),
      // Not at once: where the menu closes before the click is reported, that would lose the choice.
      callback: () => setTimeout(resolve, 100, null),
    })
  })

ipcMain.handle('item-menu', (event, actions: ReadonlyArray<ItemAction>, at: Point) =>
  isOurs(event) && window ? choose(window, at, actions, (action) => ITEM_ACTIONS[action]) : null,
)

/** What the user wants of a step: a rule against one of its commands, or to know whether Claude does it again. */
export type StepChoice = 'again' | { readonly never: string }

ipcMain.handle('step-menu', async (event, choices: ReadonlyArray<StepChoice>, selectionText: string, at: Point) => {
  if (!isOurs(event) || !window) return null
  // This menu is there instead of that of text.
  const editFlags = { canCut: false, canCopy: selectionText !== '', canPaste: false, canSelectAll: false }
  const step = {
    dictionarySuggestions: [],
    editFlags,
    isEditable: false,
    linkURL: '',
    misspelledWord: '',
    selectionText,
  }
  const items = await textItems(event.sender, step)
  const before = items.length > 0 ? [...items, { type: 'separator' } as const] : []
  const label = (choice: StepChoice) =>
    choice === 'again' ? 'Would It Do This Again?' : `Never Run “${choice.never}”…`
  return choose(window, at, choices, label, before)
})

const FILE_MENU = {
  openBeside: 'Open Beside',
  compareFile: 'File…',
  compareClipboard: 'Clipboard',
  compareBase: 'Base Branch',
  search: 'Search in This Folder',
  newFile: 'New File',
  newFolder: 'New Folder',
  rename: 'Rename',
  reveal: 'Reveal in Finder',
  copyPath: 'Copy Relative Path',
  trash: 'Move to Trash',
  closeOthers: 'Close Others',
  closeAll: 'Close All',
} as const
export type FileAction = keyof typeof FILE_MENU
/** What was clicked: `root` is the folder that holds everything, which can't be renamed or removed. */
export type FileMenuOf = 'root' | 'folder' | 'file' | 'tab'

ipcMain.handle('file-menu', (event, of: FileMenuOf, at: Point) => {
  const parent = window
  if (!isOurs(event) || !parent) return null
  return new Promise<FileAction | null>((resolve) => {
    const item = (action: FileAction): MenuItemConstructorOptions => ({
      label: FILE_MENU[action],
      click: () => resolve(action),
    })
    const line = { type: 'separator' } as const
    const compare = [item('compareFile'), item('compareClipboard'), item('compareBase')]
    Menu.buildFromTemplate([
      ...(of === 'file' || of === 'tab' ? [item('openBeside'), { label: 'Compare With', submenu: compare }, line] : []),
      ...(of === 'folder' ? [item('search'), line] : []),
      ...(of === 'tab' ? [] : [item('newFile'), item('newFolder'), line]),
      item('reveal'),
      ...(of === 'root' ? [] : [item('copyPath')]),
      ...(of === 'root' || of === 'tab' ? [] : [line, item('rename'), item('trash')]),
      ...(of === 'tab' ? [line, item('closeOthers'), item('closeAll')] : []),
    ]).popup({ window: parent, ...inWindow(at, parent), callback: () => setTimeout(resolve, 100, null) })
  })
})

ipcMain.handle('confirm-close-file', async (event, name: string) => {
  if (!isOurs(event) || !window) return 'cancel'
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: `Save the changes to “${name}”?`,
    detail: 'They are lost if you don’t.',
    buttons: ['Save', 'Cancel', 'Don’t Save'],
    defaultId: 0,
    cancelId: 1,
  })
  return (['save', 'cancel', 'discard'] as const)[response] ?? 'cancel'
})

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }])

// A second instance would sweep the first one's agents and write to the same database.
if (!app.requestSingleInstanceLock()) {
  // On a full disk nobody gets the lock, and the app would be gone without a word.
  if (hasNoRoom(app.getPath('userData')))
    dialog.showErrorBox('The disk is full', 'Free some space, then open Hearthside again.')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (app.isReady()) showWindow()
  })
  // From Finder, the Dock icon or `open -a Hearthside .`, also before the app is ready.
  app.on('open-file', (event, path) => {
    event.preventDefault()
    void Promise.all([realpath(path).catch(() => path), app.whenReady()]).then(([folder]) =>
      showPage('open-folder', folder),
    )
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    if (app.isReady()) showWindow()
  })
  app.on('before-quit', (event) => {
    if (isBackendDown) return
    event.preventDefault()
    quit.ask()
  })
  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_, __, allow) => allow(false))
    protocol.handle('app', serveRenderer)
    addMenu()
    app.dock?.setIcon(icon)
    if (process.platform === 'darwin') addTray()
    awake.setOn(windowState.stayAwake())
    powerMonitor.on('on-ac', awake.look)
    powerMonitor.on('on-battery', awake.look)
    powerMonitor.on('shutdown', quit.shutdown)
    startBackend()
    openWindow()
    quickAsk.setShortcut(windowState.quickAsk())
  })
}
