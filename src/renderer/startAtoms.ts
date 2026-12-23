import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import type { Pair, Template } from '../shared/rpc/start.ts'
import { Backend } from './backend.ts'
import { saved } from './ui.ts'

const watchedTemplates = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTemplates', undefined)))))
  .pipe(Atom.keepAlive)
const NO_TEMPLATES: ReadonlyArray<Template> = []
export const templatesAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedTemplates), () => NO_TEMPLATES))

const watchedPairs = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPairs', undefined)))))
  .pipe(Atom.keepAlive)
/** The pair that a thread is in, if any. */
export const pairAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get): Pair | null => {
    const pairs = AsyncResult.getOrElse(get(watchedPairs), () => [])
    return pairs.find(({ one, other }) => one === id || other === id) ?? null
  }),
)
/** The thread that is shown beside the other one of its pair, instead of by itself. */
export const comparedAtom = saved<ThreadId | null>('compared', null)

export const branchPatternAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadBranchPattern', { projectId }))),
)
