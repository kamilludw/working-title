// Loaded before the app: nothing else gives a test the icon in the menu bar and the notifications.
const { globalShortcut, Notification, Tray } = require('electron')

const { on } = Tray.prototype
Tray.prototype.on = function (...args) {
  globalThis.tray = this
  return on.apply(this, args)
}
Tray.prototype.popUpContextMenu = (menu) => {
  globalThis.trayMenu = menu
}

// Real ones would work in every app of whoever uses this computer.
globalThis.shortcuts = {}
globalThis.takenShortcuts = []
globalShortcut.register = (keys, run) => {
  if (globalThis.takenShortcuts.includes(keys)) return false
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
