import type { Theme } from './appearance.ts'

/** Shortcuts for quick ask. macOS uses none of them itself. */
export const QUICK_ASK_KEYS = ['⌥Space', '⌥⇧Space', '⌘⇧Space'] as const
export type QuickAskKeys = (typeof QUICK_ASK_KEYS)[number]

/** What the main process keeps of Settings → General. */
export interface General {
  /** Null for no shortcut. macOS doesn't tell when another app has the same one. */
  readonly quickAsk: QuickAskKeys | null
  readonly theme: Theme
  /** While a chat works, on battery down to 20%. */
  readonly stayAwake: boolean
  /** `needsApproval`: macOS wants the user to allow it first. Null when the app isn't installed. */
  readonly openAtLogin: 'on' | 'off' | 'needsApproval' | null
}
