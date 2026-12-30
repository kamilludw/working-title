import type { BusyChat } from '../shared/host.ts'

/** Another app can stop a logout, and then the next quit is the user's again. */
const SHUTDOWN = 60_000

export type Choice = 'whenDone' | 'cancel' | 'now'

/** Whether the app may go. Asks first while chats have a turn, and can wait until they are done. */
export const makeQuit = (app: {
  readonly ask: (chats: ReadonlyArray<BusyChat>) => Promise<Choice>
  readonly closeWindow: () => void
  /** Only once. */
  readonly leave: () => void
}) => {
  let state: 'open' | 'asking' | 'waiting' | 'leaving' = 'open'
  let chats: ReadonlyArray<BusyChat> = []
  /** Set for a moment once macOS logs out, restarts or shuts down. */
  let shutdown: ReturnType<typeof setTimeout> | null = null

  const leave = () => {
    // First, as leaving empties the list.
    state = 'leaving'
    app.leave()
  }
  const askFirst = async () => {
    state = 'asking'
    const choice = await app.ask(chats)
    // macOS shut down meanwhile.
    if (state !== 'asking') return
    if (choice === 'now' || (choice === 'whenDone' && chats.length === 0)) return leave()
    state = choice === 'cancel' ? 'open' : 'waiting'
    if (state === 'waiting') app.closeWindow()
  }

  return {
    ask: () => {
      if (state === 'leaving') return
      if (shutdown !== null || state === 'waiting' || chats.length === 0) return leave()
      if (state === 'open') void askFirst()
    },
    shutdown: () => {
      if (shutdown !== null) clearTimeout(shutdown)
      shutdown = setTimeout(() => {
        shutdown = null
      }, SHUTDOWN)
    },
    /** Those that have a turn, or whose check decides whether they go on. */
    setChats: (next: ReadonlyArray<BusyChat>) => {
      chats = next
      if (state === 'waiting' && chats.length === 0) leave()
    },
    /** The user is back. */
    callOff: () => {
      if (state === 'waiting') state = 'open'
    },
    /** For how many chats it waits. Null when it doesn't. */
    waitsFor: () => (state === 'waiting' ? chats.length : null),
  }
}
