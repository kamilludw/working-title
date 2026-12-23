import { contextBridge, ipcRenderer } from 'electron'

const bridge = {
  /** Asks for a folder and for trust in it. Null when the user cancels either. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('pick-folder'),
  confirmDelete: (name: string, path: string): Promise<boolean> => ipcRenderer.invoke('confirm-delete', name, path),
  confirmRemoveAccount: (name: string): Promise<boolean> => ipcRenderer.invoke('confirm-remove-account', name),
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
