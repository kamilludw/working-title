// Loaded before the app: nothing else gives a test the icon in the menu bar and the notifications.
const { Notification, Tray } = require('electron')

const { on } = Tray.prototype
Tray.prototype.on = function (...args) {
  globalThis.tray = this
  return on.apply(this, args)
}
Tray.prototype.popUpContextMenu = (menu) => {
  globalThis.trayMenu = menu
}

// Real ones would bother whoever uses this computer.
globalThis.notifications = []
Notification.prototype.show = function () {
  globalThis.notifications.push(this)
}
Notification.prototype.close = function () {
  globalThis.notifications = globalThis.notifications.filter((other) => other !== this)
}
