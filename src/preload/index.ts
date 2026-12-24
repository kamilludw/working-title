import { contextBridge, ipcRenderer } from 'electron'
import type { GitQuestion } from '../main/gitQuestions.ts'
import type { FileAction, FileMenuOf } from '../main/index.ts'
import type { Appearance } from '../shared/appearance.ts'
import type { Shortcuts } from '../shared/commands.ts'
import type { ThreadId } from '../shared/domain.ts'
import type { General, QuickAskKeys } from '../shared/general.ts'
import type { ItemAction } from '../shared/menu.ts'
import type { PickedElement, PreviewAction, PreviewPlace, PreviewState } from '../shared/preview.ts'
import type { KeyPress } from '../shared/shortcuts.ts'

/** Where the last right-click was, or what stands for it with the keyboard. */
let clicked = { x: 0, y: 0 }
window.addEventListener(
  'contextmenu',
  ({ clientX, clientY }) => {
    clicked = { x: clientX, y: clientY }
  },
  true,
)

/** Lets the page listen to a channel, also to the last message from before it was ready. */
const listenTo = <A extends ReadonlyArray<unknown>>(channel: string) => {
  let listener: ((...args: A) => void) | null = null
  let missed: A | null = null
  ipcRenderer.on(channel, (_, ...args) => {
    if (listener) listener(...(args as unknown as A))
    else missed = args as unknown as A
  })
  return (next: (...args: A) => void) => {
    listener = next
    if (missed) next(...missed)
    missed = null
    return () => {
      listener = null
    }
  }
}
export interface RemovedWorktree {
  readonly name: string
  /** Null when it isn't merged. */
  readonly mergedBranch: string | null
  /** What only exists there. */
  readonly files: number
  readonly commits: number
  readonly repositories: number
  readonly chats: number
}

const bridge = {
  /** `open` runs when the user picks Settings in a menu. Returns what stops that. */
  onOpenSettings: listenTo<[]>('open-settings'),
  /** The same for a chat, in a notification or the menu bar. */
  onOpenThread: listenTo<[ThreadId]>('open-thread'),
  /** The same for a folder, dropped on the app or opened with it. */
  onOpenFolder: listenTo<[string]>('open-folder'),
  trustFolder: (path: string): Promise<boolean> => ipcRenderer.invoke('trust-folder', path),
  /** Asks for a folder and for trust in it. Null when the user cancels either. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('pick-folder'),
  confirmDelete: (name: string, path: string): Promise<boolean> => ipcRenderer.invoke('confirm-delete', name, path),
  /** Says what goes and what would be lost. Null when the user keeps them. */
  confirmRemoveWorktrees: (
    worktrees: ReadonlyArray<RemovedWorktree>,
  ): Promise<{ readonly deleteBranches: boolean } | null> => ipcRenderer.invoke('confirm-remove-worktrees', worktrees),
  confirmDeleteForGood: (what: 'template' | 'schedule' | 'MCP server', name: string): Promise<boolean> =>
    ipcRenderer.invoke('confirm-delete-for-good', what, name),
  confirmRemoveAccount: (name: string): Promise<boolean> => ipcRenderer.invoke('confirm-remove-account', name),
  /** `untracked` files go to the Trash; the changes to others are gone for good. */
  confirmDiscard: (path: string, untracked: boolean): Promise<boolean> =>
    ipcRenderer.invoke('confirm-discard', path, untracked),
  /** `operation` as git names it: “rebase”. */
  confirmAbort: (operation: string): Promise<boolean> => ipcRenderer.invoke('confirm-abort', operation),
  /** A dropped stash can't be brought back. */
  confirmDropStash: (name: string): Promise<boolean> => ipcRenderer.invoke('confirm-drop-stash', name),
  /** Asks before git does something that others would notice, or that is hard to take back. */
  confirmGit: (question: GitQuestion): Promise<boolean> => ipcRenderer.invoke('confirm-git', question),
  /** `into` is a branch. `auto`: once GitHub allows it. */
  confirmMerge: (merge: {
    readonly title: string
    readonly number: number
    readonly into: string
    readonly auto: boolean
  }): Promise<boolean> => ipcRenderer.invoke('confirm-merge', merge),
  /** Asks before a program that still runs in a terminal is stopped. */
  confirmStop: (program: string): Promise<boolean> => ipcRenderer.invoke('confirm-stop', program),
  appearance: (): Promise<Appearance> => ipcRenderer.invoke('appearance'),
  setAppearance: (appearance: Appearance): Promise<void> => ipcRenderer.invoke('set-appearance', appearance),
  /** Null in Quick ask's window, as these are the settings of the main one. */
  general: (): Promise<General | null> => ipcRenderer.invoke('general'),
  setQuickAsk: (keys: QuickAskKeys | null): Promise<General | null> => ipcRenderer.invoke('set-quick-ask', keys),
  setOpenAtLogin: (on: boolean): Promise<General | null> => ipcRenderer.invoke('set-open-at-login', on),
  /** What Quick ask's window can do besides asking the backend. */
  quickAsk: {
    close: (): Promise<void> => ipcRenderer.invoke('quick-ask-close'),
    /** Closes it, and shows a chat in the main window. */
    open: (threadId: ThreadId): Promise<void> => ipcRenderer.invoke('quick-ask-open', threadId),
  },
  /** The backend is gone, and every request with it. */
  onBackendStopped: listenTo<[]>('backend-stopped'),
  /** Loads the page again too. */
  restartBackend: (): Promise<void> => ipcRenderer.invoke('restart-backend'),
  /** In Finder. */
  showLog: (): Promise<void> => ipcRenderer.invoke('show-log'),
  copy: (text: string): Promise<void> => ipcRenderer.invoke('copy', text),
  /** Asks where, and resolves to whether it was saved. */
  saveMarkdown: (name: string, text: string): Promise<boolean> => ipcRenderer.invoke('save-markdown', name, text),
  /** The text on the clipboard, if any. */
  readClipboard: (): Promise<string> => ipcRenderer.invoke('read-clipboard'),
  /** Shows the right-click menu of a project or thread where that was clicked. Null when nothing was chosen. */
  itemMenu: (actions: ReadonlyArray<ItemAction>): Promise<ItemAction | null> =>
    ipcRenderer.invoke('item-menu', actions, clicked),
  /** In Finder, or whatever the system uses. Resolves to what went wrong, or null. */
  openFolder: (path: string): Promise<string | null> => ipcRenderer.invoke('open-folder', path),
  /** Shows the right-click menu of a file or folder where that was clicked. */
  fileMenu: (of: FileMenuOf): Promise<FileAction | null> => ipcRenderer.invoke('file-menu', of, clicked),
  /** What to do with a file's unsaved text before it is closed. */
  confirmCloseFile: (name: string): Promise<'save' | 'discard' | 'cancel'> =>
    ipcRenderer.invoke('confirm-close-file', name),
  /** The keys of the app's commands, for the menu and for while the preview's page has the focus. */
  setShortcuts: (shortcuts: Shortcuts): void => ipcRenderer.send('shortcuts', shortcuts),
  /** The page of a dev server, that the main process shows over ours. */
  preview: {
    /** `visit` comes back in what `onState` hears about it. */
    open: (visit: string, url: string): Promise<void> => ipcRenderer.invoke('preview-open', visit, url),
    /** Shows it there. */
    place: (place: PreviewPlace): Promise<void> => ipcRenderer.invoke('preview-place', place),
    /** Hides it until it is placed again. Resolves to a picture of it, as a `data:` URL. */
    cover: (): Promise<string | null> => ipcRenderer.invoke('preview-cover'),
    do: (action: PreviewAction): Promise<void> => ipcRenderer.invoke('preview-do', action),
    /** Resolves when the user has clicked an element, or to null when they stopped. */
    pick: (): Promise<PickedElement | null> => ipcRenderer.invoke('preview-pick'),
    /** A PNG of what is visible. */
    screenshot: (): Promise<Uint8Array<ArrayBuffer> | null> => ipcRenderer.invoke('preview-screenshot'),
    onState: listenTo<[PreviewState]>('preview-state'),
    onKey: listenTo<[KeyPress]>('preview-key'),
  },
  /** The backend connection arrives as a window message, because the bridge can't pass ports. */
  connect: () => ipcRenderer.send('connect'),
}
export type Bridge = typeof bridge

ipcRenderer.on('port', (event) => window.postMessage('backend-port', window.location.origin, [...event.ports]))
contextBridge.exposeInMainWorld('bridge', bridge)
