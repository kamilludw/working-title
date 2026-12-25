import type { ApprovalId, ThreadId } from './domain.ts'

/** A chat in the menu of the menu bar's icon. */
export interface BusyChat {
  readonly threadId: ThreadId
  readonly title: string
  /** The name of its project. Null for a chat without one. */
  readonly project: string | null
  readonly needsYou: boolean
}

export const shorten = (text: string, length: number) => (text.length > length ? `${text.slice(0, length)}…` : text)
/** What a chat is called outside the window. The project comes first, as macOS cuts the end. */
export const fullTitle = (project: string | null, title: string) =>
  project === null ? title : `${shorten(project, 24)} · ${title}`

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

/** What the backend hears when the page crashed, which can't say itself that nobody sees it any more. */
export const PAGE_GONE = 'page-gone'

/** The answer that the user gave in a notification. */
export interface Answer {
  readonly _tag: 'Answer'
  readonly threadId: ThreadId
  readonly approvalId: ApprovalId
  readonly decision: 'accept' | 'decline'
}
