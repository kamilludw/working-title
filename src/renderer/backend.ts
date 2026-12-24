import { BrowserWorker } from '@effect/platform-browser'
import { Effect, Layer, Stream } from 'effect'
import { AsyncResult, Atom, AtomRpc } from 'effect/reactivity'
import { RpcClient } from 'effect/rpc'
import type { Bridge } from '../preload/index.ts'
import type { AccountId, ImageId, Place, ProjectId, ThreadId } from '../shared/domain.ts'
import type { SharedDoc } from '../shared/rpc/context.ts'
import { BackendRpc } from '../shared/rpc.ts'
import * as Transcript from '../shared/transcript.ts'
import { leavingAtom } from './leavingChats.ts'

declare global {
  interface Window {
    readonly bridge: Bridge
  }
}

const connect = Effect.callback<MessagePort>((resume) => {
  const onMessage = (event: MessageEvent) => {
    const [port] = event.ports
    if (event.source !== window || event.data !== 'backend-port' || !port) return
    window.removeEventListener('message', onMessage)
    resume(Effect.succeed(port))
  }
  window.addEventListener('message', onMessage)
  window.bridge.connect()
})

export class Backend extends AtomRpc.Service<Backend>()('hearthside/renderer/Backend', {
  group: BackendRpc,
  protocol: Layer.unwrap(
    Effect.map(connect, (port) =>
      // One connection carries everything: subscriptions stay open, so it must never count as full.
      RpcClient.layerProtocolWorker({ size: 1, concurrency: Number.MAX_SAFE_INTEGER }).pipe(
        Layer.provide(BrowserWorker.layer(() => port)),
      ),
    ),
  ),
}) {}

const everythingAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchWorkspace', undefined)))),
)
export const workspaceAtom = Atom.make((get) => {
  const leaving = new Set(get(leavingAtom).map(({ id }) => id))
  return AsyncResult.map(get(everythingAtom), (workspace) => ({
    ...workspace,
    threads: workspace.threads.filter(({ id }) => !leaving.has(id)),
  }))
}).pipe(Atom.keepAlive)

export const transcriptAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(
    Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchThread', { threadId })))).pipe(
      Stream.scan(() => Transcript.empty, Transcript.apply),
      // Skip the seed: the first real state is the snapshot.
      Stream.drop(1),
    ),
  ),
)

export const modelsAtom = Atom.family((of: { readonly projectId: ProjectId; readonly accountId: AccountId }) =>
  Backend.runtime.atom(Backend.use((client) => client('ListModels', of))),
)
/** Kept, so that the menu opens at once the next time. */
export const skillsAtom = Atom.family((of: { readonly projectId: ProjectId; readonly accountId: AccountId }) =>
  Backend.runtime.atom(Backend.use((client) => client('ListSkills', of))).pipe(Atom.keepAlive),
)
/** Kept for a while, so that the next `@` has its files at once. */
export const filesAtom = Atom.family((place: Place) =>
  Backend.runtime
    .atom(
      Backend.use((client) =>
        client('ListFiles', { place }).pipe(Effect.map((files) => files.split('\0').filter(Boolean))),
      ),
    )
    .pipe(Atom.setIdleTTL('10 minutes')),
)
/** An image of a message, as something the page may show. */
export const imageAtom = Atom.family((of: { readonly threadId: ThreadId; readonly id: ImageId }) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadImage', of))).pipe(Atom.setIdleTTL('1 minute')),
)
/** The models of every account in a project. */
export const catalogsAtom = Atom.family((projectId: ProjectId) =>
  Atom.make((get) => {
    const workspace = get(workspaceAtom)
    const accounts = AsyncResult.isSuccess(workspace) ? workspace.value.accounts : []
    return new Map(accounts.map(({ id }) => [id, get(modelsAtom({ projectId, accountId: id }))]))
  }),
)

export const statusAtom = Atom.family((accountId: AccountId) =>
  Backend.runtime.atom(Backend.use((client) => client('AccountStatus', { accountId }))),
)
/** Kept, so that opening and closing Settings doesn't ask the agents again. */
export const usageAtom = Atom.family((accountId: AccountId) =>
  Backend.runtime.atom(Backend.use((client) => client('AccountUsage', { accountId }))).pipe(Atom.keepAlive),
)
export const healthAtom = Backend.runtime.atom(Backend.use((client) => client('ReadHealth', undefined)))
export const dailyUsageAtom = Backend.runtime.atom(Backend.use((client) => client('ReadUsage', undefined)))
export const threadUsageAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadThreadUsage', { threadId }))),
)
export const projectContextAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadProjectContext', { projectId }))),
)
/** Look it up by the same object each time. */
export const docAtom = Atom.family((doc: SharedDoc) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadDoc', { doc }))),
)
/** These two are read anew each time they are shown, as agents write them too. */
export const memoryAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(Backend.use((client) => client('ListMemory', { projectId }))).pipe(Atom.setIdleTTL(0)),
)
export const claudeNotesAtom = Atom.family((projectId: ProjectId) =>
  Backend.runtime.atom(Backend.use((client) => client('CountClaudeNotes', { projectId }))).pipe(Atom.setIdleTTL(0)),
)
export const mcpServersAtom = Backend.runtime.atom(Backend.use((client) => client('ListMcpServers', undefined)))
export const sharedSkillsAtom = Backend.runtime.atom(Backend.use((client) => client('ListSharedSkills', undefined)))
export const schedulesAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchSchedules', undefined)))),
)
export const followUpsAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFollowUps', undefined)))),
)
/** Signs in for as long as something shows it, and no longer waits once done. */
export const signInAtom = Atom.family((accountId: AccountId) =>
  Backend.runtime.atom(
    Stream.unwrap(Backend.use((client) => Effect.succeed(client('SignIn', { accountId })))).pipe(
      Stream.scan(
        (): { readonly link: string | null; readonly rejected: string | null } => ({ link: null, rejected: null }),
        (now, step) => (step._tag === 'Link' ? { ...now, link: step.url } : { ...now, rejected: step.reason }),
      ),
    ),
  ),
)

export const preferencesAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPreferences', undefined)))))
  .pipe(Atom.keepAlive)
export const searchAtom = Atom.family((query: string) =>
  Backend.runtime.atom(Backend.use((client) => client('SearchChats', { query }))),
)

export type Call = (client: Backend['Service']) => Effect.Effect<unknown, { readonly message: string }>

/** Runs any request. Concurrent, because by default a second call would cancel the first. */
export const callAtom = Backend.runtime.fn((call: Call) => Backend.use(call), { concurrent: true }).pipe(Atom.keepAlive)
