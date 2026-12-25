import type { ApprovalId, ThreadId } from './domain.ts'

/** A chat in the menu of the menu bar's icon. */
export interface BusyChat {
  readonly threadId: ThreadId
  readonly title: string
  readonly needsYou: boolean
}

/** How the backend ends when a full disk kept it from starting. The number that the system has for that. */
export const DISK_FULL = 28

/** What the backend asks of the main process. */
export type ToMain =
  /** All chats that work or need the user, those that need them first. `working`: the Mac should stay awake for them. */
  | { readonly _tag: 'BusyChats'; readonly chats: ReadonlyArray<BusyChat>; readonly working: boolean }
  /** Replaces the chat's last notification. */
  | {
      readonly _tag: 'Notify'
      readonly threadId: ThreadId
      readonly title: string
      readonly body: string
      readonly sound: boolean
      /** Set when the notification itself can answer. */
      readonly approvalId: ApprovalId | null
    }
  /** The chat's last notification is no longer true, or the user has seen the chat. */
  | { readonly _tag: 'Withdraw'; readonly threadId: ThreadId }

/** The answer that the user gave in a notification. */
export interface Answer {
  readonly _tag: 'Answer'
  readonly threadId: ThreadId
  readonly approvalId: ApprovalId
  readonly decision: 'accept' | 'decline'
}
