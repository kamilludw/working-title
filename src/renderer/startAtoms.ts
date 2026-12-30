import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { PROVIDER_NAMES, type ProjectId, type Thread, type ThreadId } from '../shared/domain.ts'
import type { Rival, Template } from '../shared/rpc/start.ts'
import { nameSides, type Side } from '../shared/sides.ts'
import { Backend, catalogsAtom, workspaceAtom } from './backend.ts'
import { saved } from './saved.ts'
import { resolve } from './settings.ts'

export const watchedTemplates = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTemplates', undefined)))))
  .pipe(Atom.keepAlive)
const NO_TEMPLATES: ReadonlyArray<Template> = []
export const templatesAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedTemplates), () => NO_TEMPLATES))

const watchedGroups = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchGroups', undefined)))))
  .pipe(Atom.keepAlive)
/** The threads that a thread is compared with, and itself. Null when none of the others is left. */
export const groupAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get): ReadonlyArray<Thread> | null => {
    const workspace = get(workspaceAtom)
    const group = AsyncResult.getOrElse(get(watchedGroups), () => []).find((all) => all.some((other) => other === id))
    if (!group || !AsyncResult.isSuccess(workspace)) return null
    const { threads } = workspace.value
    const found = group.flatMap((other) => threads.find((thread) => thread.id === other) ?? [])
    return found.length > 1 && found.some((thread) => thread.id === id) ? found : null
  }),
)
/** The model of a thread as the user knows it. */
export const sideOf = (get: <A>(atom: Atom.Atom<A>) => A, { account, projectId, provider, settings }: Thread): Side => {
  const catalog = get(catalogsAtom(projectId)).get(account)
  const now = catalog && AsyncResult.isSuccess(catalog) ? resolve(catalog.value, settings, provider) : null
  const { effort, model } = now?.shown ?? settings
  return { model: now?.model?.name ?? model ?? PROVIDER_NAMES[provider], effort }
}
/** What these threads are called beside each other, by their models. */
export const sideNamesAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get): ReadonlyMap<ThreadId, string> => {
    const group = get(groupAtom(id)) ?? []
    const names = nameSides(group.map((thread) => sideOf(get, thread)))
    return new Map(group.map((thread, at) => [thread.id, names[at] ?? '']))
  }),
)
const watchedForks = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchForks', undefined)))))
  .pipe(Atom.keepAlive)
/** The thread that a fork can be merged into. Null for any other thread. */
export const mainOfAtom = Atom.family((id: ThreadId) =>
  Atom.make((get): Thread | null => {
    const fork = AsyncResult.getOrElse(get(watchedForks), () => []).find(({ threadId }) => threadId === id)
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] as ReadonlyArray<Thread> }))
    return threads.find((thread) => thread.id === fork?.main) ?? null
  }),
)
/** The thread that is shown beside its group, instead of by itself. */
export const comparedAtom = saved<ThreadId | null>('compared', null)

export const branchPatternAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('ReadBranchPattern', { projectId }),
)

/** The models that were compared last, but for the chat's own. */
export const rivalsAtom = saved<ReadonlyArray<Rival>>('rivals', [])
