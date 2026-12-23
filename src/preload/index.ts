import { contextBridge, ipcRenderer } from 'electron'

let openSettings: (() => void) | null = null
/** Asked for before the page was ready. */
let settingsWanted = false
ipcRenderer.on('open-settings', () => {
  if (openSettings) openSettings()
  else settingsWanted = true
})

const bridge = {
  /** `open` runs when the user picks Settings in a menu. Returns what stops that. */
  onOpenSettings: (open: () => void) => {
    openSettings = open
    if (settingsWanted) open()
    settingsWanted = false
    return () => {
      openSettings = null
    }
  },
  /** Asks for a folder and for trust in it. Null when the user cancels either. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('pick-folder'),
  confirmDelete: (name: string, path: string): Promise<boolean> => ipcRenderer.invoke('confirm-delete', name, path),
  confirmRemoveAccount: (name: string): Promise<boolean> => ipcRenderer.invoke('confirm-remove-account', name),
  /** `into` is a branch. `auto`: once GitHub allows it. */
  confirmMerge: (merge: {
    readonly title: string
    readonly number: number
    readonly into: string
    readonly auto: boolean
  }): Promise<boolean> => ipcRenderer.invoke('confirm-merge', merge),
  copy: (text: string): Promise<void> => ipcRenderer.invoke('copy', text),
  /** Shows the right-click menu of a project or thread at the pointer. Null when nothing was chosen. */
  itemMenu: (): Promise<'rename' | null> => ipcRenderer.invoke('item-menu'),
  /** In Finder, or whatever the system uses. Resolves to what went wrong, or null. */
  openFolder: (path: string): Promise<string | null> => ipcRenderer.invoke('open-folder', path),
  /** The backend connection arrives as a window message, because the bridge can't pass ports. */
  connect: () => ipcRenderer.send('connect'),
}
export type Bridge = typeof bridge

ipcRenderer.on('port', (event) => window.postMessage('backend-port', window.location.origin, [...event.ports]))
contextBridge.exposeInMainWorld('bridge', bridge)
