// Loaded before the app: nothing else gives a test the icon in the menu bar.
const { Tray } = require('electron')

const { on } = Tray.prototype
Tray.prototype.on = function (...args) {
  globalThis.tray = this
  return on.apply(this, args)
}
Tray.prototype.popUpContextMenu = (menu) => {
  globalThis.trayMenu = menu
}
