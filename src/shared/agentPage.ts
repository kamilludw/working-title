import type { ThreadId } from './domain.ts'
import type { Problem, Viewport } from './preview.ts'

/** What an agent can do with its page. A `ref` is a number that `Read` gave to an element. */
export type PageAction =
  /** `url` is of this computer. */
  | { readonly _tag: 'Open'; readonly url: string }
  /** `screen` counts from the top of the page, in heights of the window. Null leaves things as they are. */
  | {
      readonly _tag: 'Look'
      readonly ref: number | null
      readonly screen: number | null
      readonly size: Viewport | null
    }
  /** `from` is the character to go on at. */
  | { readonly _tag: 'Read'; readonly from: number }
  /** Changes nothing: what a click there would click. */
  | { readonly _tag: 'Describe'; readonly ref: number | null }
  | { readonly _tag: 'Click'; readonly ref: number }
  /** Replaces what is there. */
  | { readonly _tag: 'Type'; readonly ref: number; readonly text: string }
  /** To whatever has the focus. */
  | { readonly _tag: 'Press'; readonly key: string }
  /** What went wrong in the page since the last time. */
  | { readonly _tag: 'Console' }

/** What came of it. All of it but `url` is the page's word. */
export interface PageAnswer {
  readonly url: string
  readonly title: string
  /** The text of the page, or the name of an element. */
  readonly text: string
  /** What happened that can't be seen in the page, such as a dialog. */
  readonly notes: ReadonlyArray<string>
  readonly problems: ReadonlyArray<Problem>
  /** How many problems `Console` would give now. */
  readonly unread: number
  /** A JPEG in base64. */
  readonly image: string | null
}

/** From the backend to the main process, which has the pages. One page per chat. */
export type PageRequest =
  | { readonly _tag: 'AgentPage'; readonly request: number; readonly threadId: ThreadId; readonly action: PageAction }
  | { readonly _tag: 'CloseAgentPage'; readonly threadId: ThreadId }
export interface PageReply {
  readonly _tag: 'PageReply'
  readonly request: number
  readonly result:
    | { readonly answer: PageAnswer }
    /** `error` is the app's word. `notes` are the page's, as in an answer. */
    | { readonly error: string; readonly notes: ReadonlyArray<string> }
}
