import { type MenuItemConstructorOptions, Notification, powerMonitor } from 'electron'
import type { ThreadId } from '../shared/domain.ts'
import { type Answer, type BusyChat, fullTitle, shorten, type ToMain } from '../shared/host.ts'
import type { ToDo } from './awake.ts'
import { type TrayState, trayOf } from './tray.ts'

/** More would push the rest of the menu out of sight. */
export const IN_MENU = 8
const DECISIONS = [
  { decision: 'accept', text: 'Allow once' },
  { decision: 'decline', text: 'Decline' },
] as const

/** Shows outside the window which chats work and which need the user. */
export const makeAttention = (app: {
  readonly openThread: (id: ThreadId) => void
  readonly showAll: () => void
  readonly showWindow: () => void
  readonly answer: (answer: Answer) => void
  readonly onTray: (tray: TrayState) => void
  readonly onToDo: (toDo: ToDo) => void
  /** The chats that a quit would cut off. */
  readonly onTurns: (chats: ReadonlyArray<BusyChat>) => void
}) => {
  let chats: ReadonlyArray<BusyChat> = []
  /** Also keeps them from being collected as garbage, and their clicks with them. */
  const shown = new Map<ThreadId, Notification>()
  /** The one that says that the backend stopped. */
  let stopped: Notification | null = null

  /** The one that says that chats stop when the Mac sleeps. */
  let sleepy: Notification | null = null

  /** Whether macOS refused the last one that it said anything about. */
  let refused = false

  const withdraw = (id: ThreadId) => {
    shown.get(id)?.close()
    shown.delete(id)
  }

  const withdrawStopped = () => {
    stopped?.close()
    stopped = null
  }

  const show = (notification: Notification) => {
    // macOS only shows them for a signed app, and when the user allows it.
    notification.on('failed', (_, error) => {
      refused = true
      console.error('The notification was not shown.', error)
    })
    notification.on('show', () => {
      refused = false
    })
    notification.show()
  }

  const notify = (message: Extract<ToMain, { _tag: 'Notify' }>) => {
    const { approvalId, body, sound, threadId, title } = message
    withdraw(threadId)
    const notification = new Notification({
      title,
      body,
      silent: sound === null,
      // In the app's `Contents/Resources`.
      ...(sound && { sound: `${sound}.wav` }),
      hasReply: 'canReply' in message,
      actions: approvalId === null ? [] : DECISIONS.map(({ text }) => ({ type: 'button', text })),
    })
    notification.on('click', () => app.openThread(threadId))
    notification.on('action', ({ actionIndex }) => {
      const chosen = DECISIONS[actionIndex]
      if (approvalId !== null && chosen) app.answer({ _tag: 'Answer', threadId, approvalId, decision: chosen.decision })
    })
    notification.on('reply', ({ reply }) => {
      const text = reply.trim()
      // On the lock screen it may be anybody's.
      if (text === '' || powerMonitor.getSystemIdleState(1) === 'locked') return
      app.answer({ _tag: 'Reply', threadId, text })
    })
    shown.set(threadId, notification)
    show(notification)
  }

  const setChats = (next: ReadonlyArray<BusyChat>, toDo: Omit<ToDo, 'chats'>, goesOnAt: number | null) => {
    chats = next
    const tray = trayOf(chats, goesOnAt)
    app.onTray(tray)
    app.onToDo({ ...toDo, chats: chats.length - tray.waiting })
    app.onTurns(chats.filter(({ hasTurn }) => hasTurn))
  }

  return {
    isRefused: () => refused,
    receive: (message: ToMain) => {
      switch (message._tag) {
        case 'BusyChats':
          return setChats(message.chats, { working: message.working, onBattery: message.onBattery }, message.goesOnAt)
        case 'Notify':
          return notify(message)
        case 'Withdraw':
          return withdraw(message.threadId)
      }
    },
    /** What was said is no longer true: the backend stopped. */
    reset: () => {
      for (const id of [...shown.keys()]) withdraw(id)
      withdrawStopped()
      setChats([], { working: false, onBattery: false }, null)
    },
    /** For who can't see that the window says so. Silent, as only the backend knows whether the user wants a sound. */
    tellStopped: (diskFull: boolean) => {
      withdrawStopped()
      stopped = new Notification({
        title: 'Hearthside stopped working',
        body: diskFull
          ? 'The disk is full. Agents and terminals have stopped.'
          : 'Its background process ended, and agents and terminals with it.',
        silent: true,
      })
      stopped.on('click', app.showWindow)
      show(stopped)
    },
    /** Nothing in the window says so. */
    tellSleepy: (chats: number, charge: number | null) => {
      sleepy = new Notification({
        title: charge === null ? 'On battery' : `Battery at ${charge}%`,
        body: `${chats === 1 ? '1 chat stops' : `${chats} chats stop`} when the Mac sleeps.`,
        silent: true,
      })
      sleepy.on('click', app.showAll)
      show(sleepy)
    },
    withdrawSleepy: () => {
      sleepy?.close()
      sleepy = null
    },
    /** The user looks at the window, which says so itself. */
    withdrawStopped,
    menu: (): ReadonlyArray<MenuItemConstructorOptions> => {
      const listed = chats.slice(0, IN_MENU)
      const group = (label: string, needsYou: boolean): ReadonlyArray<MenuItemConstructorOptions> => {
        const members = listed.filter((chat) => chat.needsYou === needsYou)
        if (members.length === 0) return []
        return [
          { type: 'header', label },
          ...members.map(({ project, threadId, title }) => ({
            label: fullTitle(project, shorten(title, 60)),
            click: () => app.openThread(threadId),
          })),
        ]
      }
      const groups = [...group('Needs you', true), ...group('Working', false)]
      if (groups.length === 0) return []
      const more = chats.length - listed.length
      return [...groups, ...(more > 0 ? [{ label: `${more} more…`, click: app.showAll }] : []), { type: 'separator' }]
    },
  }
}
