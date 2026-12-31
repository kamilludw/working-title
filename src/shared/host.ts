import type { ApprovalId, ThreadId } from './domain.ts'

/** A chat in the menu of the menu bar's icon. */
export interface BusyChat {
  readonly threadId: ThreadId
  readonly title: string
  /** The name of its project. Null for a chat without one. */
  readonly project: string | null
  readonly needsYou: boolean
  /** Not for one that ended with a question. */
  readonly hasTurn: boolean
  /** Whether anything is done in it now, or before long, rather than waited for. */
  readonly works: boolean
}

export const shorten = (text: string, length: number) => (text.length > length ? `${text.slice(0, length)}…` : text)
/** What a chat is called outside the window. The project comes first, as macOS cuts the end. */
export const fullTitle = (project: string | null, title: string) =>
  project === null ? title : `${shorten(project, 24)} · ${title}`

/** How the backend ends when a full disk kept it from starting. The number that the system has for that. */
export const DISK_FULL = 28

/** What the backend asks of the main process. */
export type ToMain =
  /**
   * All chats that work or need the user, those that need them first. `working`: the Mac should stay awake on mains
   * power. `onBattery`: on battery too, as something is done and not only waited for. `goesOnAt`: when the next chat goes
   * on by itself, in milliseconds, if that is before long.
   */
  | {
      readonly _tag: 'BusyChats'
      readonly chats: ReadonlyArray<BusyChat>
      readonly working: boolean
      readonly onBattery: boolean
      readonly goesOnAt: number | null
    }
  /** Replaces the chat's last notification. */
  | ({
      readonly _tag: 'Notify'
      readonly threadId: ThreadId
      readonly title: string
      readonly body: string
      /** A knock when the chat goes no further without the user. Null for none. */
      readonly sound: 'knock' | 'click' | null
    } & (
      | {
          /** Set when the notification itself can answer. */
          readonly approvalId: ApprovalId | null
        }
      | {
          readonly approvalId: null
          /** It shows the agent's own last words, so it takes a message to the chat. */
          readonly canReply: true
        }
    ))
  /** The chat's last notification is no longer true, or the user has seen the chat. */
  | { readonly _tag: 'Withdraw'; readonly threadId: ThreadId }

/** What the backend hears when the page crashed, which can't say itself that nobody sees it any more. */
export const PAGE_GONE = 'page-gone'

/** What the user said in a notification. */
export type Answer =
  | {
      readonly _tag: 'Answer'
      readonly threadId: ThreadId
      readonly approvalId: ApprovalId
      readonly decision: 'accept' | 'decline'
    }
  | { readonly _tag: 'Reply'; readonly threadId: ThreadId; readonly text: string }
