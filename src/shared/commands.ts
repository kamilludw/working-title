interface Known {
  readonly title: string
  /** Unless the user chose others. As a Mac shows them: `⌘⇧F`, held keys in the order ⌃⌘⇧⌥. Letters are capitals. */
  readonly keys?: string
  /** Not in the palette: it only makes sense as a shortcut. */
  readonly hidden?: true
  /** Its keys work while a dialog is open too, which it replaces. What is behind a dialog doesn't change. */
  readonly overDialog?: true
}

/** Every command of the app, by where it belongs. What they do is said where they are possible, by `useAppCommands`. */
const GROUPS = {
  App: {
    palette: { title: 'Commands and chats', keys: '⌘K', hidden: true, overDialog: true },
    sidebar: { title: 'Show or hide the sidebar', keys: '⌘B' },
    overview: { title: 'Overview', keys: '⌘⇧D', overDialog: true },
    back: { title: 'Back', keys: '⌘[' },
    forward: { title: 'Forward', keys: '⌘]' },
    point: { title: 'Point at a part of Hearthside', keys: '⌘⇧C', overDialog: true },
    'next-area': { title: 'Next part of the window', keys: 'F6', hidden: true },
    'previous-area': { title: 'Previous part of the window', keys: '⇧F6', hidden: true },
    settings: { title: 'Settings', keys: '⌘,' },
    shortcuts: { title: 'Keyboard shortcuts', keys: '⌘⇧?', overDialog: true },
    'new-thread': { title: 'New chat', keys: '⌘N', overDialog: true },
    'new-scratch': { title: 'New scratch chat' },
    tickets: { title: 'Start from a ticket', keys: '⌘⇧N', overDialog: true },
    'bring-in': { title: 'Bring in a conversation' },
    'open-ticket': { title: 'Open the ticket' },
    'copy-ticket': { title: 'Copy the ticket’s key' },
    'day-report': { title: 'What I did' },
    'add-project': { title: 'Add project' },
    'search-chats': { title: 'Search all chats', keys: '⌘⇧K', overDialog: true },
    find: { title: 'Find in chat or terminal', keys: '⌘F' },
    'next-message': { title: 'Next message of yours', keys: '⌃⌘↓' },
    'previous-message': { title: 'Previous message of yours', keys: '⌃⌘↑' },
    'next-needing': { title: 'Next chat that needs you', keys: '⌘⇧A', overDialog: true },
    'next-chat': { title: 'Next chat', keys: '⌘⌥↓', overDialog: true },
    'previous-chat': { title: 'Previous chat', keys: '⌘⌥↑', overDialog: true },
    'chat-1': { title: 'Chat 1', keys: '⌘1', hidden: true, overDialog: true },
    'chat-2': { title: 'Chat 2', keys: '⌘2', hidden: true, overDialog: true },
    'chat-3': { title: 'Chat 3', keys: '⌘3', hidden: true, overDialog: true },
    'chat-4': { title: 'Chat 4', keys: '⌘4', hidden: true, overDialog: true },
    'chat-5': { title: 'Chat 5', keys: '⌘5', hidden: true, overDialog: true },
    'chat-6': { title: 'Chat 6', keys: '⌘6', hidden: true, overDialog: true },
    'chat-7': { title: 'Chat 7', keys: '⌘7', hidden: true, overDialog: true },
    'chat-8': { title: 'Chat 8', keys: '⌘8', hidden: true, overDialog: true },
    'chat-9': { title: 'Chat 9', keys: '⌘9', hidden: true, overDialog: true },
    pin: { title: 'Pin or unpin this chat' },
    'mark-unread': { title: 'Mark this chat as unread' },
    'follow-up': { title: 'Follow up…' },
    shorten: { title: 'Shorten the answer' },
    'side-question': { title: 'Ask on the side', keys: '⌘;' },
    'second-answer': { title: 'Ask the other agent too, without showing it this answer' },
    'keep-going': { title: 'Keep going, or no longer' },
    fix: { title: 'Fix until it passes' },
    fork: { title: 'Fork with another model…' },
    archive: { title: 'Archive this chat' },
    finish: { title: 'Finish this chat' },
    'set-aside': { title: 'Set aside in this chat' },
    export: { title: 'Export this chat' },
    'panel-changes': { title: 'Show Changes', keys: '⌘⇧G' },
    'panel-files': { title: 'Show Files', keys: '⌘⇧E' },
    'panel-pullRequest': { title: 'Show Pull request', keys: '⌘⇧R' },
    terminal: { title: 'Show Terminal', keys: '⌘J' },
    'new-terminal': { title: 'New terminal', keys: '⌘⇧J' },
    'run-command': { title: 'Run a project command' },
    'last-tests': { title: 'Run the last test again', keys: '⌘⌥R' },
    'pull-requests': { title: 'Pull requests', keys: '⌘⇧P' },
    'open-file': { title: 'Open file', keys: '⌘P' },
    'search-files': { title: 'Search in files', keys: '⌘⇧F' },
    'replace-in-files': { title: 'Replace in files', keys: '⌘⇧H' },
  },
  Lists: {
    'context-menu': { title: 'Menu of what is selected', keys: '⌃⏎', hidden: true },
  },
  Files: {
    'save-file': { title: 'Save file', keys: '⌘S' },
    // Not ⌘W, which is the window's.
    'close-file': { title: 'Close file', keys: '⌘⌥W' },
    'close-others': { title: 'Close the other files' },
    'close-all': { title: 'Close all files' },
    'open-beside': { title: 'Open this file beside', keys: '⌘\\' },
    'code-back': { title: 'Back in the code', keys: '⌃-' },
    'code-forward': { title: 'Forward in the code', keys: '⌃⇧_' },
    'other-half': { title: 'Go to the other half of the editor' },
    'next-change': { title: 'Next change', keys: '⌥F5' },
    'previous-change': { title: 'Previous change', keys: '⇧⌥F5' },
    'show-change': { title: 'Show what this line was before' },
    'edit-here': { title: 'Change with the agent', keys: '⌘I' },
    // Not ⌥Z, which types a letter on some keyboards.
    'wrap-lines': { title: 'Word wrap', keys: '⌘⌥Z' },
    'run-file-tests': { title: 'Run this file’s tests', keys: '⌘⌥T' },
    'run-test': { title: 'Run the test at the cursor' },
    blame: { title: 'Show or hide blame' },
    'blame-line': { title: 'Show the commit of this line' },
    'file-history': { title: 'History of this file' },
    'compare-file': { title: 'Compare with a file…' },
    'compare-clipboard': { title: 'Compare with the clipboard' },
    'compare-base': { title: 'Compare with the base branch' },
  },
  Code: {
    definition: { title: 'Go to definition', keys: 'F12' },
    references: { title: 'Find references', keys: '⇧F12' },
    'rename-symbol': { title: 'Rename symbol', keys: 'F2' },
    'quick-fix': { title: 'Quick fixes', keys: '⌘.' },
    format: { title: 'Format file', keys: '⇧⌥F' },
    'send-selection': { title: 'Send the selection to the chat', keys: '⌘L' },
    'next-problem': { title: 'Next problem', keys: 'F8' },
    'previous-problem': { title: 'Previous problem', keys: '⇧F8' },
    'file-symbols': { title: 'Symbols in this file', keys: '⌘⇧O' },
    'project-symbols': { title: 'Symbols in the project', keys: '⌘T' },
    'format-on-save': { title: 'Format on save' },
    'restart-language': { title: 'Restart language servers' },
  },
  Changes: {
    'take-part': { title: 'Stage or unstage the change or selected lines', keys: 'S' },
    'discard-part': { title: 'Discard the change or selected lines', keys: '⌫' },
    'open-line': { title: 'Open this line in the editor', keys: 'O' },
    draft: { title: 'Write commit message or pull request' },
    'second-opinion': { title: 'Review with the other agent' },
    'new-review': { title: 'New review with the other agent' },
    'git-Fetch': { title: 'Fetch' },
    'git-Pull': { title: 'Pull' },
    'git-Push': { title: 'Push' },
    'git-ForcePush': { title: 'Force push…' },
    'git-Branches': { title: 'Switch branch…' },
    'git-Update': { title: 'Update from the base branch' },
    'git-Squash': { title: 'Squash commits…' },
    'git-Undo': { title: 'Undo the last git action' },
  },
} as const satisfies Record<string, Record<string, Known>>

type Groups = typeof GROUPS
export type CommandGroup = keyof Groups
export type CommandId = { [Name in CommandGroup]: keyof Groups[Name] }[CommandGroup]
export interface Command extends Known {
  readonly id: CommandId
  readonly group: CommandGroup
}
export const COMMANDS = Object.entries(GROUPS).flatMap(([group, commands]) =>
  Object.entries<Known>(commands).map(([id, known]) => ({ ...known, id, group }) as Command),
)
const BY_ID = Object.fromEntries(COMMANDS.map((command) => [command.id, command])) as Record<CommandId, Command>
export const commandOf = (id: CommandId) => BY_ID[id]

/** What the user changed, by command. Null for no keys. It can have commands of another version of the app. */
export type ChangedKeys = Readonly<Record<string, string | null>>
/** The keys that every command has now. Those without any aren't in it. */
export type Shortcuts = Readonly<Partial<Record<CommandId, string>>>

export const shortcutsWith = (changed: ChangedKeys): Shortcuts => {
  const chosen = new Set(COMMANDS.flatMap(({ id }) => changed[id] ?? []))
  return Object.fromEntries(
    COMMANDS.flatMap(({ id, keys }) => {
      const own = changed[id]
      if (own !== undefined) return own === null ? [] : [[id, own]]
      // A newer version may bring a command with keys that the user gave to another.
      return keys === undefined || chosen.has(keys) ? [] : [[id, keys]]
    }),
  )
}

/** Gives a command other keys, or none, and takes them from whichever had them. */
export const changeKeys = (changed: ChangedKeys, id: CommandId, keys: string | null): ChangedKeys => {
  const { [id]: _, ...others } = changed
  const before = keys === null ? null : takenBy(shortcutsWith(others), id, keys)
  return {
    ...(before ? changeKeys(others, before, null) : others),
    ...(keys !== (commandOf(id).keys ?? null) && { [id]: keys }),
  }
}

const takenBy = (shortcuts: Shortcuts, id: CommandId, keys: string) =>
  COMMANDS.find((other) => other.id !== id && shortcuts[other.id] === keys)?.id ?? null

const MENU = ['⌘R', '⌘⌥I', '⌘0', '⌘=', '⌘-', '⌘+', '⌘⇧+']
const MACOS = [
  ...['⌘Q', '⌃⌘Q', '⌘W', '⌘H', '⌘⌥H', '⌘M', '⌘⌥M', '⌘`', '⌘⇧~', '⌃⌘F', '⌘⌥D', '⌘⌥Esc', '⌃⌘Space', '⌘⌥Space', 'F11'],
  ...['⌘⇧Q', '⌘⇧⌥Q', '⌘F5', '⌘⌥F5'],
  ...['⌘⇧3', '⌘⇧4', '⌘⇧5', '⌘A', '⌘C', '⌘V', '⌘⇧⌥V', '⌘X', '⌘Z', '⌘⇧Z'],
]
/** Moves, deletes, sends or chooses, in every text field and list. */
const MOVES = /^[⌃⌘⌥]?(?:[↑↓←→⌫⌦⏎⇥]|Space|Esc|Home|End|PageUp|PageDown)$/

/** Why a command can't have some keys, or not without taking them from another one. */
export type KeyProblem =
  { readonly _tag: 'Refused'; readonly why: string } | { readonly _tag: 'Taken'; readonly by: CommandId }

export const problemWith = (id: CommandId, keys: string, shortcuts: Shortcuts): KeyProblem | null => {
  const refused = (why: string) => ({ _tag: 'Refused', why }) as const
  const standard = commandOf(id).keys
  const by = takenBy(shortcuts, id, keys)
  if (by) return { _tag: 'Taken', by }
  if (keys === standard) return null
  // Only pressed where nothing can be typed.
  const isPlain = standard !== undefined && /^(?:[A-Z]|⌫)$/.test(standard)
  if (isPlain && /^⇧?(?:[^⇧⌥⌘⌃]|⌫|⌦)$/u.test(keys) && !/[↑↓←→⏎⇥]/.test(keys)) return null
  if (MENU.includes(keys)) return refused(`The menu uses ${keys}.`)
  if (MACOS.includes(keys) || MOVES.test(keys.replace('⇧', ''))) return refused(`macOS uses ${keys}.`)
  if (/^⌃⇧?[^⌘⌥]$/u.test(keys)) return refused(`The terminal uses ${keys}.`)
  return /[⌘⌃]|F\d/.test(keys) ? null : refused(`${keys} types. Hold ⌘ too.`)
}
