import {
  askedAt,
  isActive,
  mayGoOn,
  type ProjectId,
  type Thread,
  type ThreadId,
  type Workspace,
} from '../shared/domain.ts'
import type { FollowUp } from '../shared/followUp.ts'
import type { Lookout } from '../shared/lookout.ts'
import { count } from '../shared/markdown.ts'
import type { SecondAnswer } from '../shared/rpc/care.ts'
import type { SetAside } from '../shared/rpc/setAside.ts'
import type { Fork, Group } from '../shared/rpc/start.ts'
import type { Terminal } from '../shared/rpc/terminal.ts'
import {
  type ListedWorktree,
  type Loss,
  MOST_COUNTED,
  MOST_OWN,
  type OwnIgnored,
  type WorktreeState,
} from '../shared/rpc/worktrees.ts'
import { nameSome } from '../shared/transcript.ts'
import { chatsIn, finishing } from './chats.ts'

type Chats = Pick<Workspace, 'projects' | 'threads'>

const FIXED: Record<NonNullable<ListedWorktree['fixed']>, string> = {
  main: 'The repo itself',
  project: 'The folder of a project',
  parent: 'Has other worktrees inside',
  locked: 'Locked with git worktree lock',
}
export const isLossless = ({ commits, files, repositories }: Loss) => commits + files + repositories === 0

const amountIn = ({ files, path, repo }: OwnIgnored) => {
  if (!path.endsWith('/') || (files === 0 && !repo)) return path
  const number = files > MOST_COUNTED ? `over ${MOST_COUNTED.toLocaleString('en')} files` : count(files, 'file')
  return `${path} (${[...(files > 0 ? [number] : []), ...(repo ? ['a repo'] : [])].join(' and ')})`
}
/** As in a question about them. */
export const nameOwn = (ignored: ReadonlyArray<OwnIgnored>) => {
  const names = ignored.map(amountIn)
  return names.length < MOST_OWN ? nameSome(names) : `${names.slice(0, 3).join(', ')} and many more`
}

/** Why a worktree can't go now, or null. `making`: the folders that are still being made. */
export const busyWith = ({ fixed, path }: ListedWorktree, all: Chats, making: ReadonlyArray<string>) => {
  if (fixed) return FIXED[fixed]
  if (making.includes(path)) return 'Still being made'
  return chatsIn(all, path).some(({ state }) => isActive(state)) ? 'A chat is working here' : null
}

/** What is known of a worktree in this window. */
export interface Known {
  readonly all: Chats
  readonly making: ReadonlyArray<string>
  readonly state: WorktreeState | null | undefined
  readonly hasUnsaved: boolean
}
/** Why it can't go without a second thought, or null. */
export const keptFor = (worktree: ListedWorktree, { all, hasUnsaved, making, state }: Known) => {
  const busy = busyWith(worktree, all, making)
  if (busy) return busy
  if (hasUnsaved) return 'Has unsaved text'
  return state && isLossless(state.loss) ? null : 'Has work that is nowhere else'
}
/** Whether Clean up ticks it. */
export const isOver = (worktree: ListedWorktree, known: Known) =>
  known.state?.merged === true && known.state.ignored?.length === 0 && keptFor(worktree, known) === null

/** What may still happen, or is still open, in any chat. */
export interface Ahead {
  readonly followUps: ReadonlyArray<FollowUp>
  readonly lookouts: ReadonlyArray<Lookout>
  readonly terminals: ReadonlyArray<Terminal>
  readonly forks: ReadonlyArray<Fork>
  readonly groups: ReadonlyArray<Group>
  readonly secondAnswers: ReadonlyArray<SecondAnswer>
  readonly setAside: ReadonlyArray<SetAside>
  readonly onScreen: ReadonlyArray<ThreadId>
  readonly hasUnsent: (id: ThreadId) => boolean
}

const isIn = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`)

/**
 * The chats that are archived with a worktree that goes while nobody watches, or null when it has to stay: for a chat
 * that isn't over, or one elsewhere that may still need the folder.
 */
export const chatsToArchive = (
  worktree: ListedWorktree,
  known: Known,
  ahead: Ahead,
): ReadonlyArray<ThreadId> | null => {
  const { path } = worktree
  const { all } = known
  if (!isOver(worktree, known)) return null
  const inside = chatsIn(all, path)
  const ids = new Set(inside.map(({ id }) => id))
  const expecting = new Set([
    ...ahead.followUps.map(({ threadId }) => threadId),
    ...ahead.lookouts.flatMap(({ next, threadId }) => (next === null ? [] : [threadId])),
  ])
  const isLive = (id: ThreadId) => all.threads.some((thread) => thread.id === id)
  const isOpen = (thread: Thread) =>
    thread.pinned ||
    thread.unread !== null ||
    thread.background.length > 0 ||
    mayGoOn(thread.state) ||
    askedAt(thread.state) !== null ||
    ahead.onScreen.includes(thread.id) ||
    ahead.hasUnsent(thread.id) ||
    ahead.setAside.some(({ isShown, threadId }) => !isShown && threadId === thread.id) ||
    finishing(thread, all, expecting) === null
  const needsFolder =
    // Those in the archive only count with something that brings them back, or that is still to be fetched from them.
    inside.some((thread) => (thread.archived ? expecting.has(thread.id) : isOpen(thread))) ||
    ahead.lookouts.some(({ next, stays }) => next !== null && stays?.worktree === path) ||
    ahead.terminals.some(({ root }) => isIn(path, root)) ||
    ahead.secondAnswers.some(({ main, threadId }) => isLive(main) && (ids.has(threadId) || ids.has(main))) ||
    ahead.forks.some(
      ({ main, threadId }) => isLive(main) && isLive(threadId) && (ids.has(threadId) || ids.has(main)),
    ) ||
    ahead.groups.some((group) => group.filter(isLive).length > 1 && group.some((id) => ids.has(id))) ||
    all.threads.some(
      ({ moveLine }) =>
        (moveLine?._tag === 'Moved' && moveLine.from.worktree?.path === path) ||
        (moveLine?._tag === 'Asks' && isIn(path, moveLine.folder)),
    )
  return needsFolder ? null : inside.flatMap(({ archived, id }) => (archived ? [] : [id]))
}

const DAY = 24 * 60 * 60_000
/**
 * `last`: when it last looked. `cleared`: the names of those that went. `going`: the one that is being removed, as the
 * window can close before it hears that it went. All in milliseconds.
 */
export interface Clearing {
  readonly on: boolean
  readonly last: number
  readonly cleared: ReadonlyArray<{ readonly name: string; readonly at: number }>
  readonly going: { readonly worktree: ListedWorktree; readonly state: WorktreeState; readonly at: number } | null
}
export const OFF: Clearing = { on: false, last: 0, cleared: [], going: null }

/**
 * What a look at the clock comes to. After more than two days, or with a last time that is still to come, the clock may
 * have been set while the app was closed, and all would look older than it is. Then a day has to pass first.
 */
export const whatIsDue = ({ last, on }: Clearing, now: number): 'nothing' | 'note' | 'clear' => {
  const since = now - last
  if (!on || (since >= 0 && since < DAY)) return 'nothing'
  return since < 0 || since > 2 * DAY ? 'note' : 'clear'
}
export const lately = ({ cleared }: Clearing, now: number) => cleared.filter(({ at }) => now - at < 30 * DAY)

export const clearingKey = (id: ProjectId) => `clearing-${id}`
/** Keys that have a chat's id, but nothing that the user wrote. */
const NO_TEXT = /^(seen|reviewed|findings)-/
export const isTextOf = (id: ThreadId, key: string) => key.includes(id) && !NO_TEXT.test(key)
