import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { GitQuestion } from '../main/gitQuestions.ts'
import type { FileAction, FileMenuOf } from '../main/index.ts'
import type { Appearance } from '../shared/appearance.ts'
import type { Shortcuts } from '../shared/commands.ts'
import type { ThreadId } from '../shared/domain.ts'
import type { General, QuickAskKeys } from '../shared/general.ts'
import type { ItemAction } from '../shared/menu.ts'

/** Where the last right-click was, or what stands for it with the keyboard. */
let clicked = { x: 0, y: 0 }
window.addEventListener(
  'contextmenu',
  ({ clientX, clientY }) => {
    clicked = { x: clientX, y: clientY }
  },
  true,
)

/** Lets the page listen to a channel, also to what came before it was ready: only the last message, or all. */
const listenTo = <A extends ReadonlyArray<unknown>>(channel: string, keeps: 'last' | 'all' = 'last') => {
  let listener: ((...args: A) => void) | null = null
  let missed: ReadonlyArray<A> = []
  ipcRenderer.on(channel, (_, ...args) => {
    if (listener) listener(...(args as unknown as A))
    else missed = [...(keeps === 'all' ? missed : []), args as unknown as A]
  })
  return (next: (...args: A) => void) => {
    listener = next
    for (const args of missed) next(...args)
    missed = []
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
  /** Files with text that was never saved. */
  readonly unsaved: number
  readonly commits: number
  readonly repositories: number
  readonly chats: number
  readonly followUps: number
  /** Scripts that are still to look at something there. */
  readonly lookouts: number
  /** Chats whose agent has yet to wake itself. */
  readonly timers: number
  readonly terminals: number
  /** Names what git ignores and only it has. Empty when there is none. */
  readonly ignored: string
}

/** Why worktrees go. `Finish`: the chat `title` is archived with its worktree. `ClearAway`: from now on by themselves. */
export type Removal =
  { readonly _tag: 'Remove' } | { readonly _tag: 'Finish'; readonly title: string } | { readonly _tag: 'ClearAway' }

const bridge = {
  /** `open` runs when the user picks Settings in a menu. Returns what stops that. */
  onOpenSettings: listenTo<[]>('open-settings'),
  /** The same for all chats, in the menu bar. */
  onOpenOverview: listenTo<[]>('open-overview'),
  /** The same for a chat, in a notification or the menu bar. */
  onOpenThread: listenTo<[ThreadId]>('open-thread'),
  /** The same for a folder, dropped on the app or opened with it. */
  onOpenFolder: listenTo<[string]>('open-folder', 'all'),
  /** The user picked Quote for what is selected in the chat. */
  onQuote: listenTo<[]>('quote'),
  /** Whether the window fills the screen, where macOS hides its buttons. */
  onFullScreen: listenTo<[boolean]>('full-screen'),
  /** When somebody last touched the Mac, once nobody is there. Null when somebody is back. */
  onLeft: listenTo<[number | null]>('left'),
  trustFolder: (path: string): Promise<boolean> => ipcRenderer.invoke('trust-folder', path),
  /** Asks for a folder and for trust in it. Null when the user cancels either. */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('pick-folder'),
  /** Asks about a project. `unsaved`: how many files have text that would be lost. */
  confirmDelete: (name: string, path: string, unsaved: number): Promise<boolean> =>
    ipcRenderer.invoke('confirm-delete', name, path, unsaved),
  /** Says what goes and what would be lost. Null when the user keeps them. */
  confirmRemoveWorktrees: (
    worktrees: ReadonlyArray<RemovedWorktree>,
    removal: Removal,
  ): Promise<{ readonly deleteBranches: boolean } | null> =>
    ipcRenderer.invoke('confirm-remove-worktrees', worktrees, removal),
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
  confirmReset: (): Promise<boolean> => ipcRenderer.invoke('confirm-reset'),
  confirmGit: (question: GitQuestion): Promise<boolean> => ipcRenderer.invoke('confirm-git', question),
  /** `into` is a branch. `auto`: once GitHub allows it. */
  confirmMerge: (merge: {
    readonly title: string
    readonly number: number
    readonly into: string
    readonly auto: boolean
    /** What is only on this Mac. */
    readonly notInIt: string | null
  }): Promise<boolean> => ipcRenderer.invoke('confirm-merge', merge),
  /** Asks before a program that still runs in a terminal is stopped. */
  confirmStop: (program: string): Promise<boolean> => ipcRenderer.invoke('confirm-stop', program),
  appearance: (): Promise<Appearance> => ipcRenderer.invoke('appearance'),
  setAppearance: (appearance: Appearance): Promise<void> => ipcRenderer.invoke('set-appearance', appearance),
  /** Whether macOS refused to show the last notification. */
  areNotificationsRefused: (): Promise<boolean> => ipcRenderer.invoke('notifications-refused'),
  /** Null in Quick ask's window, as these are the settings of the main one. */
  general: (): Promise<General | null> => ipcRenderer.invoke('general'),
  setQuickAsk: (keys: QuickAskKeys | null): Promise<General | null> => ipcRenderer.invoke('set-quick-ask', keys),
  setStayAwake: (on: boolean): Promise<General | null> => ipcRenderer.invoke('set-stay-awake', on),
  setOpenAtLogin: (on: boolean): Promise<General | null> => ipcRenderer.invoke('set-open-at-login', on),
  /** What Quick ask's window can do besides asking the backend. */
  quickAsk: {
    close: (): Promise<void> => ipcRenderer.invoke('quick-ask-close'),
    /** Closes it, and shows a chat in the main window. */
    open: (threadId: ThreadId): Promise<void> => ipcRenderer.invoke('quick-ask-open', threadId),
  },
  /** The backend is gone, and every request with it. Says whether a full disk kept it from starting. */
  onBackendStopped: listenTo<[boolean]>('backend-stopped'),
  /** Loads the page again too. */
  restartBackend: (): Promise<void> => ipcRenderer.invoke('restart-backend'),
  /** In Finder. */
  showLog: (): Promise<void> => ipcRenderer.invoke('show-log'),
  /** Puts the page's localStorage on the disk now. */
  flushStorage: (): void => ipcRenderer.send('flush-storage'),
  /** With `html`, apps that take text formatted get that. */
  copy: (text: string, html: string | null = null): Promise<void> => ipcRenderer.invoke('copy', text, html),
  /** Where a dropped file is. Empty when it is not on the disk. */
  pathOf: (file: File): string => webUtils.getPathForFile(file),
  /** Asks where, and resolves to whether it was saved. */
  saveMarkdown: (name: string, text: string): Promise<boolean> => ipcRenderer.invoke('save-markdown', name, text),
  /** The text on the clipboard, if any. */
  readClipboard: (): Promise<string> => ipcRenderer.invoke('read-clipboard'),
  /** Shows the right-click menu of a project or thread where that was clicked. Null when nothing was chosen. */
  itemMenu: (actions: ReadonlyArray<ItemAction>): Promise<ItemAction | null> =>
    ipcRenderer.invoke('item-menu', actions, clicked),
  /** The same for a step, with what the user may want agents never to run, and what can be done with the text in it that is selected. Resolves to the one that was chosen. */
  neverRunMenu: (commands: ReadonlyArray<string>, selected: string): Promise<string | null> =>
    ipcRenderer.invoke('never-run-menu', commands, selected, clicked),
  /** In Finder, or whatever the system uses. Resolves to what went wrong, or null. */
  openFolder: (path: string): Promise<string | null> => ipcRenderer.invoke('open-folder', path),
  /** Shows the right-click menu of a file or folder where that was clicked. */
  fileMenu: (of: FileMenuOf): Promise<FileAction | null> => ipcRenderer.invoke('file-menu', of, clicked),
  /** What to do with a file's unsaved text before it is closed. */
  confirmCloseFile: (name: string): Promise<'save' | 'discard' | 'cancel'> =>
    ipcRenderer.invoke('confirm-close-file', name),
  /** The keys of the app's commands, for the menu. */
  setShortcuts: (shortcuts: Shortcuts): void => ipcRenderer.send('shortcuts', shortcuts),
  /** The backend connection arrives as a window message, because the bridge can't pass ports. */
  connect: () => ipcRenderer.send('connect'),
}
export type Bridge = typeof bridge

ipcRenderer.on('port', (event) => window.postMessage('backend-port', window.location.origin, [...event.ports]))
contextBridge.exposeInMainWorld('bridge', bridge)
