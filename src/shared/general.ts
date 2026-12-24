/** Shortcuts for quick ask. macOS uses none of them itself. */
export const QUICK_ASK_KEYS = ['⌥Space', '⌥⇧Space', '⌘⇧Space'] as const
export type QuickAskKeys = (typeof QUICK_ASK_KEYS)[number]

/** What the main process keeps of Settings → General. */
export interface General {
  /** `taken`: macOS or another app has the shortcut already. */
  readonly quickAsk: { readonly keys: QuickAskKeys; readonly taken: boolean } | null
  /** On mains power, while a chat works. */
  readonly stayAwake: boolean
  /** `needsApproval`: macOS wants the user to allow it first. Null when the app isn't installed. */
  readonly openAtLogin: 'on' | 'off' | 'needsApproval' | null
}
