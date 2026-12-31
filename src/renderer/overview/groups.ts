import {
  askedAt,
  isActive,
  isChecking,
  isResting,
  needsModel,
  type Thread,
  type ThreadId,
} from '../../shared/domain.ts'
import { continuesAt, limitOf, resumesAt, stoppedBy, waitingIn } from '../../shared/limits.ts'
import { BUSY, limitText, OFFLINE, progressOf, runsText, signedOutText, wakesText } from '../../shared/obstacleText.ts'
import type { Activity } from '../../shared/rpc/overview.ts'

export interface Chat {
  readonly thread: Thread
  readonly activity: Activity | undefined
  /** Since when it waits, works or is finished, in milliseconds. */
  readonly since: number | null
}
export interface Group {
  readonly name: 'Needs you' | 'Stopped' | 'Working' | 'Unread' | 'Earlier'
  readonly chats: ReadonlyArray<Chat>
}

/** What waits in a chat until the user sends it. Null for nothing. */
export const queuedIn = (thread: Thread) => {
  const [first, ...others] = waitingIn(thread)
  if (!first) return null
  const line = first.text.trim().split('\n', 1)[0] || 'images'
  return `${others.length > 0 ? `${others.length + 1} messages wait` : 'Waiting'}: ${line}`
}

const wordsOf = ({ activity, thread }: Chat, now: number) => {
  const { provider, state } = thread
  const { failed = false, line = '' } = activity ?? {}
  if (isResting(state)) return { line: 'Goes on soon…', failed: false }
  if (isChecking(state)) return { line: 'Checking…', failed: false }
  if (state._tag === 'Running' && state.retry) return { line: progressOf(provider, state), failed }
  if (state._tag !== 'Failed' || state.obstacle?._tag === 'CutOff') return { line, failed }
  const { obstacle, reason } = state
  if (obstacle?._tag === 'Busy') return { line: BUSY, failed: false }
  if (obstacle?._tag === 'Offline') return { line: OFFLINE, failed: false }
  if (obstacle?._tag === 'SignedOut') return { line: signedOutText(provider), failed: false }
  if (obstacle?._tag !== 'Limit') return { line: failed ? line : reason, failed: true }
  const isOver = obstacle.resetsAt !== null && continuesAt(obstacle.resetsAt) <= now
  return { line: limitText(obstacle, isOver, isOver ? undefined : resumesAt(thread)), failed: false }
}

/** What a chat's row says, and whether something went wrong. Why it got no further says more than its last step. */
export const lineOf = (chat: Chat, now: number) => {
  const words = wordsOf(chat, now)
  const { background, state, timer } = chat.thread
  if (isActive(state) || isChecking(state)) return words
  // Any other chat has a line for these alone.
  const { length } = state._tag === 'Failed' ? waitingIn(chat.thread) : []
  const all = [
    words.line,
    length > 0 && (length === 1 ? 'A message waits' : `${length} messages wait`),
    background.length > 0 && runsText(background),
    timer !== null && (timer.at === null || timer.at > now) && wakesText(timer),
  ]
  return { ...words, line: all.filter(Boolean).join(' · ') }
}

const NAMES: ReadonlyArray<Group['name']> = ['Needs you', 'Stopped', 'Working', 'Unread', 'Earlier']

/** The chats by what the user has to do. `making`: those whose worktree isn't ready yet. */
export const groupsOf = (
  threads: ReadonlyArray<Thread>,
  activities: ReadonlyMap<ThreadId, Activity>,
  making: ReadonlySet<ThreadId>,
): ReadonlyArray<Group> => {
  const placed = threads
    .filter(({ archived }) => !archived)
    .map((thread): Chat & { readonly name: Group['name'] } => {
      const { id, state, unread } = thread
      const activity = activities.get(id)
      const chat = { thread, activity }
      if (askedAt(state) !== null) return { ...chat, name: 'Needs you', since: askedAt(state) }
      if (needsModel(thread)) return { ...chat, name: 'Needs you', since: null }
      if (state._tag === 'Starting' || state._tag === 'Running' || isChecking(state) || making.has(id))
        return { ...chat, name: 'Working', since: activity?.startedAt ?? null }
      // Also once it was looked at, or it would seem to be finished.
      if (stoppedBy(thread)) return { ...chat, name: 'Stopped', since: unread ?? activity?.at ?? null }
      if (unread !== null) return { ...chat, name: 'Unread', since: unread }
      return { ...chat, name: 'Earlier', since: activity?.at ?? null }
    })
  const longestFirst = (a: Chat, b: Chat) => (a.since ?? Number.MAX_SAFE_INTEGER) - (b.since ?? Number.MAX_SAFE_INTEGER)
  const newestFirst = (a: Chat, b: Chat) => (b.since ?? 0) - (a.since ?? 0)
  return NAMES.flatMap((name) => {
    const chats = placed
      .filter((chat) => chat.name === name)
      .map(({ name: _, ...chat }): Chat => chat)
      .sort(name === 'Needs you' || name === 'Working' ? longestFirst : newestFirst)
    return chats.length === 0 ? [] : [{ name, chats }]
  })
}

/** The chats that one limit stopped, where there are several. Not those that wait for its end already. */
export const togetherIn = (chats: ReadonlyArray<Chat>) => {
  const waiting = chats.flatMap(({ thread }) => {
    const limit = limitOf(thread)
    return limit && resumesAt(thread) === undefined ? [{ thread, limit }] : []
  })
  return [...Map.groupBy(waiting, ({ limit }) => limit.key)].flatMap(([key, all]) => {
    const [first] = all
    if (!first || all.length < 2) return []
    return [{ key, resetsAt: first.limit.resetsAt, threads: all.map(({ thread }) => thread) }]
  })
}

/** The chats that the newest quit or crash cut off, where there are several. Not those that are sent on anyway. */
export const cutOffIn = (chats: ReadonlyArray<Chat>, goesOn: (id: ThreadId) => boolean): ReadonlyArray<Thread> => {
  const threads = chats.flatMap(({ thread }) => {
    const obstacle = stoppedBy(thread)
    return obstacle?._tag === 'CutOff' && obstacle.at !== undefined && !goesOn(thread.id) ? [thread] : []
  })
  return threads.length < 2 ? [] : threads
}

export interface Visit {
  /** The user went to a row, so the page didn't mark it by itself. */
  readonly chosen: boolean
  readonly leftAt: number
}
/** Where the page starts: at the first question since the last visit, else where the user was. Null for the top. */
export const startOf = (groups: ReadonlyArray<Group>, marked: ThreadId | null, { chosen, leftAt }: Visit) => {
  const waiting = groups.find(({ name }) => name === 'Needs you')?.chats ?? []
  const news = waiting.find(({ since }) => since !== null && since > leftAt)
  return news?.thread.id ?? (chosen ? marked : null)
}
