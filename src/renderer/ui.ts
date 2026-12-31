import { AsyncResult, Atom } from 'effect/reactivity'
import type { ImageId, ItemId, Message, Place, ProjectId, ThreadId } from '../shared/domain.ts'
import { lineCommand } from '../shared/lineCommand.ts'
import { besideList } from '../shared/oneByOne.ts'
import { workspaceAtom } from './backend.ts'
import { arrange } from './chats.ts'
import { addToDraft } from './review.ts'
import type { SettingsSection } from './Settings.tsx'
import { saved } from './saved.ts'
import { comparedAtom } from './startAtoms.ts'

export { saved }

const PANEL_IDS = ['changes', 'files', 'pullRequest'] as const
export type PanelId = (typeof PANEL_IDS)[number]

/** The thread or project that fills the window. It may have been deleted. */
export const openedAtom = saved<ThreadId | ProjectId | null>('opened', null)
/** Shown instead of that, unless null. */
export const settingsAtom = Atom.make<SettingsSection | null>(null)
/** What is next to it. */
export const panelAtom = saved<PanelId | null>('panel', null, (id) => id === null || PANEL_IDS.includes(id))
/** Whether the panel hides the thread. */
export const wideAtom = saved('panel-wide', false)
export const terminalAtom = saved('terminal', false)
const tallForAtom = saved<ThreadId | ProjectId | null>('terminal-tall', null)
/** Whether the terminal hides everything above it. Only in what was open then: who picks another chat wants to see it. */
export const terminalTallAtom = Atom.writable(
  (get) => get(tallForAtom) !== null && get(tallForAtom) === get(openedAtom),
  (context, tall: boolean) => {
    const opened = context.get(openedAtom)
    // Another chat keeps its own.
    if (tall || context.get(tallForAtom) === opened) context.set(tallForAtom, tall ? opened : null)
  },
)
/** Opens a panel where the user sees it. */
export const showPanelAtom = Atom.writable(
  () => null,
  (context, panel: PanelId) => {
    context.set(panelAtom, panel)
    context.set(terminalTallAtom, false)
  },
)
/** Shows the thread where a panel hides it: one that fills the window or, on a narrow one, any. */
export const revealAtom = Atom.writable(
  () => null,
  (context, _: undefined) => {
    context.set(wideAtom, false)
    if (window.matchMedia('(width < 1100px)').matches) context.set(panelAtom, null)
  },
)
/** Shows the opened chat itself, whatever is there instead of it: also its terminal, or a comparison. */
export const revealChatAtom = Atom.writable(
  () => null,
  (context, _: undefined) => {
    context.set(revealAtom, undefined)
    context.set(terminalTallAtom, false)
    if (context.get(comparedAtom) === context.get(openedAtom)) context.set(comparedAtom, null)
  },
)
export const sidebarAtom = saved('sidebar', true)

/** An unsent message, kept while other threads are open. */
export const draftAtom = Atom.family((threadId: ThreadId) => saved(`draft-${threadId}`, ''))
const NO_IMAGES: ReadonlyArray<ImageId> = []
/** The images that go with it. */
export const draftImagesAtom = Atom.family((threadId: ThreadId) => saved(`draft-images-${threadId}`, NO_IMAGES))
/** The first line of a draft, or what else is in it. Null without one. */
export const unsentAtom = Atom.family((threadId: ThreadId) =>
  Atom.make((get) => {
    const [line = ''] = get(draftAtom(threadId)).trim().split('\n')
    return line || (get(draftImagesAtom(threadId)).length > 0 ? 'images' : null)
  }),
)
/** Chats that a message went off in. The workspace only shows a moment later that they are used. */
export const sentAtom = Atom.make<ReadonlySet<ThreadId>>(new Set<ThreadId>()).pipe(Atom.keepAlive)

type Unsent = Pick<Message, 'images' | 'text'>
const NOTHING: ReadonlyArray<Unsent> = []
/** What was in the message box before something took its place. The last comes back once the box is empty. */
export const setAsideAtom = Atom.family((threadId: ThreadId) => saved(`set-aside-${threadId}`, NOTHING))
/** The command that a click put in the box. As long as it is unchanged, nobody misses it. */
const offeredAtom = Atom.family((_: ThreadId) => Atom.make('').pipe(Atom.keepAlive))
/** Puts text in the box instead of what is there, which is kept unless it was only offered. */
const replaceBox = (ctx: Atom.WriteContext<null>, id: ThreadId, { images, text }: Unsent) => {
  const before = { text: ctx.get(draftAtom(id)), images: ctx.get(draftImagesAtom(id)) }
  if (before.images.length > 0 || (before.text !== '' && before.text !== ctx.get(offeredAtom(id))))
    ctx.set(setAsideAtom(id), [...ctx.get(setAsideAtom(id)), before])
  ctx.set(draftAtom(id), text)
  ctx.set(draftImagesAtom(id), images)
}
/** Sets the draft of any thread. */
export const draftsAtom = Atom.writable(
  () => null,
  (ctx, { id, message }: { readonly id: ThreadId; readonly message: Message }) => replaceBox(ctx, id, message),
)
/** Puts a message back in the box, above what is there by now. A command there gives way to it. */
export const putBackAtom = Atom.writable(
  () => null,
  (ctx, { id, message }: { readonly id: ThreadId; readonly message: Unsent }) => {
    const draft = ctx.get(draftAtom(id))
    if (lineCommand({ text: draft }) !== null) return replaceBox(ctx, id, message)
    ctx.set(draftAtom(id), [message.text, draft].filter(Boolean).join('\n\n'))
    ctx.set(draftImagesAtom(id), [...message.images, ...ctx.get(draftImagesAtom(id))])
  },
)
/** Puts something for the agent in the message box of a chat, as `addToDraft` does. */
export const addToDraftAtom = Atom.writable(
  () => null,
  (ctx, { end, id, text }: { readonly id: ThreadId; readonly text: string; readonly end?: string }) => {
    const draft = ctx.get(draftAtom(id))
    // Or Enter would run it as part of the command.
    if (lineCommand({ text: draft }) !== null)
      replaceBox(ctx, id, { text: addToDraft('', text, end), images: NO_IMAGES })
    else ctx.set(draftAtom(id), addToDraft(draft, text, end))
  },
)
/** Puts a line with a message that was put in the box, unless that is no longer as it was. */
export const besideMessageAtom = Atom.writable(
  () => null,
  (ctx, { id, line, text }: { readonly id: ThreadId; readonly text: string; readonly line: string }) => {
    if (ctx.get(draftAtom(id)) === text) ctx.set(draftAtom(id), besideList(text, line))
  },
)
/** Puts a command in the message box of a chat. `isOffered`: by an agent, and not what the user typed. */
export const commandInBoxAtom = Atom.writable(
  () => null,
  (ctx, command: { readonly id: ThreadId; readonly line: string; readonly isOffered: boolean }) => {
    const { id, isOffered, line } = command
    const text = `! ${line}`
    replaceBox(ctx, id, { text, images: NO_IMAGES })
    ctx.set(offeredAtom(id), isOffered ? text : '')
  },
)

export interface Target {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  /** On the way to another one: what is folded in it stays that way. */
  readonly passing?: true
  /** What the user searched for when this was found. */
  readonly query?: string
  /** What the item has from the one that is meant on, when the query may be in it more than once. */
  readonly rest?: string
}
/** The item that the open thread has yet to scroll to. */
export const targetAtom = Atom.make<Target | null>(null).pipe(Atom.keepAlive)

/** The chat whose question gets the focus as soon as it is there, instead of the message box. */
export const answeringAtom = Atom.make<ThreadId | null>(null).pipe(Atom.keepAlive)

const NONE: ReadonlyArray<ProjectId> = []
/** Projects whose threads the sidebar hides, and those whose archived ones it shows. */
export const closedProjectsAtom = saved('collapsed-projects', NONE)
export const openArchivesAtom = saved('open-archives', NONE)
/** What the user typed to find a thread in the sidebar. */
export const filterAtom = Atom.make('').pipe(Atom.keepAlive)

/** What is in the sidebar. */
export const groupsAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  const view = { closed: get(closedProjectsAtom), openArchives: get(openArchivesAtom), filter: get(filterAtom) }
  return AsyncResult.isSuccess(workspace) ? arrange(workspace.value, view) : []
})

export const openedThreadAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  const opened = get(openedAtom)
  return AsyncResult.isSuccess(workspace) ? workspace.value.threads.find(({ id }) => id === opened) : undefined
})
export const openedProjectAtom = Atom.make((get) => {
  const workspace = get(workspaceAtom)
  const id = get(openedThreadAtom)?.projectId ?? get(openedAtom)
  return AsyncResult.isSuccess(workspace) ? workspace.value.projects.find((project) => project.id === id) : undefined
})

/** Equal places are the same object, so that atoms can be looked up by them. */
const places = new Map<string, Place>()
export const placeOf = (projectId: ProjectId, threadId: ThreadId | null): Place => {
  const key = `${projectId}/${threadId}`
  const known = places.get(key) ?? { projectId, threadId }
  places.set(key, known)
  return known
}
/** Null when nothing is open. */
export const placeAtom = Atom.make((get) => {
  const project = get(openedProjectAtom)
  return project ? placeOf(project.id, get(openedThreadAtom)?.id ?? null) : null
})
