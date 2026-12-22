import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  MessageChannelMain,
  protocol,
  session,
  shell,
  type UtilityProcess,
  utilityProcess,
} from 'electron'

const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const ORIGIN = 'app://ui'
const RENDERER_DIR = join(import.meta.dirname, '../renderer')
const PAGE = DEV_URL ?? `${ORIGIN}/index.html`
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'"

let window: BrowserWindow | null = null
let backend: UtilityProcess | null = null
let quitting = false
const crashes: Array<number> = []

const startBackend = () => {
  const fake = !app.isPackaged && process.env.WORKING_TITLE_DRIVER === 'fake'
  const child = utilityProcess.fork(
    join(import.meta.dirname, 'backend.js'),
    [app.getPath('userData'), ...(fake ? ['fake'] : [])],
    {
      serviceName: 'working-title backend',
      stdio: 'inherit',
    },
  )
  backend = child
  child.on('exit', (code) => {
    backend = null
    if (quitting) return
    const now = Date.now()
    crashes.push(now)
    if (crashes.filter((at) => at > now - 60_000).length >= 3) {
      dialog.showErrorBox('working-title keeps crashing', `The background process stopped (code ${code}).`)
      app.quit()
      return
    }
    startBackend()
    // A fresh page is the simplest way to drop every request that was waiting on the old process.
    window?.webContents.reload()
  })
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

const isOurs = (event: IpcMainEvent | IpcMainInvokeEvent) =>
  event.senderFrame !== null &&
  event.senderFrame === window?.webContents.mainFrame &&
  event.senderFrame.url.startsWith(PAGE)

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

const openWindow = () => {
  window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 640,
    minHeight: 400,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  })
  window.on('closed', () => {
    window = null
  })
  // Agent output can contain any link: web links open in the browser, everything else is blocked.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event) => {
    if (!event.url.startsWith(PAGE)) event.preventDefault()
  })
  void window.loadURL(PAGE)
}

ipcMain.on('connect', (event) => {
  if (!isOurs(event) || !backend) return
  const { port1, port2 } = new MessageChannelMain()
  backend.postMessage('connect', [port1])
  event.sender.postMessage('port', null, [port2])
})

ipcMain.handle('pick-folder', async (event) => {
  if (!isOurs(event) || !window) return null
  const { filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
  const [folder] = filePaths
  if (!folder) return null
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: 'Do you trust the files in this folder?',
    detail: `${folder}\n\nAgents will read and change files here, and may run commands and settings the folder contains.`,
    buttons: ['Trust Folder', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  })
  return response === 0 ? folder : null
})

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }])

// A second instance would sweep the first one's agents and write to the same database.
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    if (!window && app.isReady()) openWindow()
  })
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    void stopBackend().then(() => app.quit())
  })
  void app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_, __, allow) => allow(false))
    protocol.handle('app', serveRenderer)
    startBackend()
    openWindow()
  })
}
