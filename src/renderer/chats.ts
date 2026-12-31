import {
  askedAt,
  isActive,
  isChecking,
  NEW_THREAD,
  needsModel,
  PERSISTENT,
  type Project,
  type ProjectId,
  SCRATCH,
  type Thread,
  type ThreadId,
  type Workspace,
} from '../shared/domain.ts'
import { isAhead } from '../shared/limits.ts'
import { fromHome, nameOf, parentOf } from './files/tabs.ts'

/** A project as the sidebar shows it. */
export interface Group {
  readonly project: Project
  readonly open: boolean
  /** Pinned ones first; otherwise the newest are first and they never move. */
  readonly threads: ReadonlyArray<Thread>
  readonly archived: ReadonlyArray<Thread>
  readonly archiveOpen: boolean
}

/** Whether nothing was ever sent in it. */
export const isUnused = ({ providerThreadOf, queue, state, title }: Thread) =>
  title === NEW_THREAD && providerThreadOf === null && queue.length === 0 && state._tag === 'Idle'

/** What Claude and Codex call it. Picking a model writes it down, and so does switching Fast off again. */
const NORMAL_SPEEDS: ReadonlyArray<string | null> = [null, 'standard', 'default']

/**
 * Whether it is still as every new chat is. A worktree or a pin is a choice, and so is what no new chat starts with:
 * full access, planning and what costs extra.
 */
export const isAsNew = (thread: Thread) =>
  isUnused(thread) &&
  !thread.archived &&
  !thread.pinned &&
  thread.worktree === null &&
  thread.permission !== 'full' &&
  !thread.planning &&
  NORMAL_SPEEDS.includes(thread.settings.speed) &&
  !thread.settings.ultracode &&
  thread.settings.effort !== PERSISTENT

/** Whether the user can make it unread, to come back to it. One that works or asks something shows that. */
export const canMarkUnread = ({ archived, state, unread }: Thread) =>
  !archived && unread === null && !isActive(state) && !isChecking(state) && askedAt(state) === null

/** Whether there is a conversation that another model could go on with. */
export const canFork = ({ providerThreadOf, state }: Thread) => providerThreadOf !== null && !isActive(state)

type Chats = Pick<Workspace, 'projects' | 'threads'>
const folderOf = ({ projects }: Chats, { projectId, worktree }: Thread) =>
  worktree?.path ?? projects.find(({ id }) => id === projectId)?.path

/** The chats that work in a folder, of whichever project: two can be in one repo. */
export const chatsIn = (all: Chats, folder: string) => all.threads.filter((thread) => folderOf(all, thread) === folder)

/** The other chats that work in the same folder. */
export const sharing = (all: Chats, id: ThreadId) => {
  const own = all.threads.find((thread) => thread.id === id)
  const folder = own && folderOf(all, own)
  return folder === undefined ? [] : chatsIn(all, folder).filter((thread) => thread.id !== id)
}

/** How a chat is put away for good: with its worktree, or without when it has none or another chat needs it too. */
export type Finishing =
  { readonly _tag: 'Remove'; readonly path: string } | { readonly _tag: 'Archive'; readonly shared: boolean }
/** Null while it isn't done yet, or not known to be. `expecting`: the chats in which something is still to happen. */
export const finishing = (thread: Thread, all: Chats, expecting: ReadonlySet<ThreadId> | null): Finishing | null => {
  const { archived, id, queue, state, timer, worktree } = thread
  if (archived || isActive(state) || queue.length > 0 || isAhead(timer, Date.now())) return null
  if (!expecting || expecting.has(id)) return null
  if (worktree === null) return { _tag: 'Archive', shared: false }
  const isShared = sharing(all, id).some(({ archived }) => !archived)
  return isShared ? { _tag: 'Archive', shared: true } : { _tag: 'Remove', path: worktree.path }
}

/** With fewer chats, looking is faster than typing. */
export const needsFilter = (threads: ReadonlyArray<Thread>) => threads.filter(({ archived }) => !archived).length > 15

/** Those of the user, and then Scratch, once there is a chat in it. */
export const shownProjects = (projects: ReadonlyArray<Project>, threads: ReadonlyArray<Thread>) => [
  ...projects.filter(({ id }) => id !== SCRATCH),
  ...projects.filter(({ id }) => id === SCRATCH && threads.some(({ projectId }) => projectId === SCRATCH)),
]

/**
 * What ⌘K finds a project by, and what it says after the name. The folders above are not searched: they are often the
 * same for all projects, and have the letters of most words in them.
 */
export const inPalette = ({ name, path }: Project) => {
  const folder = nameOf(path)
  return folder === name
    ? { words: name, detail: fromHome(parentOf(path)) }
    : { words: `${name} ${folder}`, detail: fromHome(path) }
}

/** A filter shows what it finds, also in projects that are closed, and nothing else. */
export const arrange = (
  { projects, threads }: { readonly projects: ReadonlyArray<Project>; readonly threads: ReadonlyArray<Thread> },
  view: {
    readonly closed: ReadonlyArray<ProjectId>
    readonly openArchives: ReadonlyArray<ProjectId>
    readonly filter: string
  },
): ReadonlyArray<Group> => {
  const wanted = view.filter.trim().toLowerCase()
  const isFiltered = wanted !== '' && needsFilter(threads)
  const found = isFiltered ? threads.filter(({ title }) => title.toLowerCase().includes(wanted)) : threads
  const groups = shownProjects(projects, threads).map((project) => {
    const own = found.filter(({ projectId }) => projectId === project.id)
    const active = own.filter(({ archived }) => !archived)
    return {
      project,
      open: isFiltered || !view.closed.includes(project.id),
      threads: [...active.filter(({ pinned }) => pinned), ...active.filter(({ pinned }) => !pinned)],
      archived: own.filter(({ archived }) => archived),
      archiveOpen: isFiltered || view.openArchives.includes(project.id),
    }
  })
  return isFiltered ? groups.filter(({ archived, threads }) => archived.length + threads.length > 0) : groups
}

/** The chats that can be seen in the sidebar, from top to bottom. */
export const inOrder = (groups: ReadonlyArray<Group>) =>
  groups.flatMap(({ archived, archiveOpen, open, threads }) =>
    open ? [...threads, ...(archiveOpen ? archived : [])] : [],
  )

/** The chat `step` further than the open one, round the ends. */
export const neighbour = (chats: ReadonlyArray<Thread>, opened: string | null, step: 1 | -1) => {
  const at = chats.findIndex(({ id }) => id === opened)
  if (at < 0) return chats.at(step === 1 ? 0 : -1)
  return chats[(at + step + chats.length) % chats.length]
}

/** Where to go from a chat that leaves the sidebar. Undefined when none is in sight around it, say in a closed project. */
export const nextAfter = (chats: ReadonlyArray<Thread>, leaving: ThreadId) => {
  if (!chats.some(({ id }) => id === leaving)) return undefined
  const next = neighbour(chats, leaving, 1)?.id
  return next === leaving ? undefined : next
}

/**
 * The chat that has waited longest for an answer, else one whose local model is gone, else the one unread longest.
 * Never the open one, so that asking again goes on. Opening one without its model doesn't settle it, so those are gone
 * through in order, and again only once nothing is unread.
 */
export const nextNeeding = (threads: ReadonlyArray<Thread>, opened: string | null): ThreadId | undefined => {
  const others = threads.filter(({ archived, id }) => !archived && id !== opened)
  const waiting = others.flatMap(({ id, state }) => {
    const since = askedAt(state)
    return since === null ? [] : [{ id, since }]
  })
  const unread = others.flatMap(({ id, unread }) => (unread === null ? [] : [{ id, since: unread }]))
  const longest = (chats: typeof waiting) => chats.sort((a, b) => a.since - b.since)[0]?.id
  const at = threads.findIndex((thread) => thread.id === opened && needsModel(thread))
  const further = threads.slice(at + 1).find((thread) => !thread.archived && needsModel(thread))
  return longest(waiting) ?? further?.id ?? longest(unread) ?? others.find(needsModel)?.id
}
