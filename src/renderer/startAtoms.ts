import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { ProjectId, Thread, ThreadId } from '../shared/domain.ts'
import type { Template } from '../shared/rpc/start.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { saved } from './ui.ts'

const watchedTemplates = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTemplates', undefined)))))
  .pipe(Atom.keepAlive)
const NO_TEMPLATES: ReadonlyArray<Template> = []
export const templatesAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedTemplates), () => NO_TEMPLATES))

const watchedPairs = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPairs', undefined)))))
  .pipe(Atom.keepAlive)
/** The other thread of the pair that a thread is in, unless it was deleted. */
export const twinAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get): Thread | null => {
    const workspace = get(workspaceAtom)
    const pair = AsyncResult.getOrElse(get(watchedPairs), () => []).find(({ one, other }) => one === id || other === id)
    if (!pair || !AsyncResult.isSuccess(workspace)) return null
    const twin = pair.one === id ? pair.other : pair.one
    return workspace.value.threads.find((thread) => thread.id === twin) ?? null
  }),
)
/** The thread that is shown beside its twin, instead of by itself. */
export const comparedAtom = saved<ThreadId | null>('compared', null)

export const branchPatternAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadBranchPattern', { projectId }))),
)
