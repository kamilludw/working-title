// Loaded before the app: nothing else gives a test the icon in the menu bar and the notifications.
const childProcess = require('node:child_process')
const { syncBuiltinESMExports } = require('node:module')
const { app, BrowserWindow, clipboard, dialog, globalShortcut, Notification, powerMonitor, Tray } = require('electron')

const { on } = Tray.prototype
Tray.prototype.on = function (...args) {
  globalThis.tray = this
  return on.apply(this, args)
}
// Electron can't read them back.
for (const [method, name] of [
  ['setImage', 'trayImage'],
  ['setToolTip', 'trayTip'],
]) {
  const set = Tray.prototype[method]
  Tray.prototype[method] = function (value) {
    globalThis[name] = value
    return set.call(this, value)
  }
}
Tray.prototype.popUpContextMenu = (menu) => {
  globalThis.trayMenu = menu
}

// The real one belongs to whoever uses this computer.
let copied = ''
/** What the last copy gave apps that take text formatted. */
globalThis.copiedHtml = null
clipboard.writeText = async (text) => {
  copied = text
  globalThis.copiedHtml = null
}
clipboard.write = async ([item]) => {
  const [text, html] = await Promise.all(['text/plain', 'text/html'].map((type) => item.getType(type)))
  copied = await text.text()
  globalThis.copiedHtml = await html.text()
}
clipboard.readText = async () => copied

// Real ones would work in every app of whoever uses this computer.
globalThis.shortcuts = {}
globalShortcut.register = (keys, run) => {
  globalThis.shortcuts[keys] = run
  return true
}
globalShortcut.unregister = (keys) => {
  delete globalThis.shortcuts[keys]
}

// Real ones would bother whoever uses this computer.
globalThis.notifications = []
Notification.prototype.show = function () {
  globalThis.notifications.push(this)
}
Notification.prototype.close = function () {
  globalThis.notifications = globalThis.notifications.filter((other) => other !== this)
}

// Every test ends with a quit, so that question has an answer of its own, whatever a test puts in place of the others.
globalThis.quits = []
globalThis.quitAnswer = 'Quit Now'
let { showMessageBox } = dialog
Object.defineProperty(dialog, 'showMessageBox', {
  get:
    () =>
    async (...args) => {
      const options = args.at(-1)
      if (!options.buttons?.includes('Quit Now')) return showMessageBox.apply(dialog, args)
      globalThis.quits.push({ message: options.message, detail: options.detail, onWindow: args.length > 1 })
      return { response: options.buttons.indexOf(globalThis.quitAnswer), checkboxChecked: false }
    },
  set: (other) => {
    showMessageBox = other
  },
})

// Nor should a test go by the real battery.
globalThis.charge = 100
const { execFile } = childProcess
childProcess.execFile = (file, ...rest) =>
  file === '/usr/bin/pmset'
    ? setImmediate(rest.at(-1), null, ` -InternalBattery-0\t${globalThis.charge}%; discharging`)
    : execFile(file, ...rest)
syncBuiltinESMExports()

// Tests click without touching the computer, which may be left alone.
powerMonitor.getSystemIdleState = () => 'active'

// Nor do the windows, unless somebody wants to look at them.
if (!process.env.HEARTHSIDE_SHOW_TESTS) {
  app.setActivationPolicy('prohibited')
  // The app may have no Dock icon then, so this only remembers what was asked for.
  let docked = true
  app.dock.show = async () => {
    docked = true
  }
  app.dock.hide = () => {
    docked = false
  }
  app.dock.isVisible = () => docked
  // A real one would take the whole screen.
  const full = new WeakSet()
  BrowserWindow.prototype.isFullScreen = function () {
    return full.has(this)
  }
  BrowserWindow.prototype.setFullScreen = function (on) {
    if (on) full.add(this)
    else full.delete(this)
    setTimeout(() => this.isDestroyed() || this.emit(on ? 'enter-full-screen' : 'leave-full-screen'), 50)
  }
  app.focus = () => {}
  // Quick ask is a panel, which gets the keys of whoever uses this computer even while another app is in front.
  BrowserWindow.prototype.show = function () {
    this.showInactive()
  }
  app.on('browser-window-created', (_, window) => {
    window.setOpacity(0)
    window.setIgnoreMouseEvents(true)
  })
}
