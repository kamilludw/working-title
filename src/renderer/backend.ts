import { BrowserWorker } from '@effect/platform-browser'
import { Effect, Layer, Option, Stream } from 'effect'
import { AsyncResult, Atom, AtomRegistry, AtomRpc } from 'effect/reactivity'
import { RpcClient } from 'effect/rpc'
import type { Bridge } from '../preload/index.ts'
import type { AccountId, Catalog, ImageId, Place, ProjectId, ThreadId } from '../shared/domain.ts'
import type { SharedDoc } from '../shared/rpc/context.ts'
import { BackendRpc } from '../shared/rpc.ts'
import * as Transcript from '../shared/transcript.ts'
import { leavingAtom } from './leavingChats.ts'
import { lastKnown } from './modelLists.ts'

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

const MINUTE = 60_000
/** Each new list can take a new process, so only a refresh asks for one that is hardly a minute old. */
export const modelsAtom = Atom.family((of: { readonly projectId: ProjectId; readonly accountId: AccountId }) =>
  Backend.runtime.atom((get) => {
    const isRefresh = Option.exists(
      get.self<AsyncResult.AsyncResult<Catalog, unknown>>(),
      (before) => !AsyncResult.isInitial(before),
    )
    return Backend.use((client) => client('ListModels', { ...of, maxAge: isRefresh ? MINUTE : 5 * MINUTE }))
  }),
)
/** Kept, so that the menu opens at once the next time. */
export const skillsAtom = Atom.family((of: { readonly place: Place; readonly accountId: AccountId }) =>
  Backend.query('ListSkills', of).pipe(Atom.keepAlive),
)
/** An image of a message, as something the page may show. */
export const imageAtom = Atom.family((of: { readonly threadId: ThreadId; readonly id: ImageId }) =>
  Backend.query('ReadImage', of).pipe(Atom.setIdleTTL('1 minute')),
)
/** The models of every account in a project, as last known. */
export const catalogsAtom = Atom.family((projectId: ProjectId) =>
  Atom.make((get) => {
    const workspace = get(workspaceAtom)
    const accounts = AsyncResult.isSuccess(workspace) ? workspace.value.accounts : []
    return new Map(accounts.map(({ id }) => [id, lastKnown(get(modelsAtom({ projectId, accountId: id })))]))
  }),
)
/** The user is about to choose. One that is being asked already isn't asked twice. */
export const refreshModels = (
  registry: AtomRegistry.AtomRegistry,
  projectId: ProjectId,
  catalogs: ReadonlyMap<AccountId, AsyncResult.AsyncResult<Catalog, unknown>>,
) => {
  for (const [accountId, { waiting }] of catalogs) if (!waiting) registry.refresh(modelsAtom({ projectId, accountId }))
}

export const statusAtom = Atom.family((accountId: AccountId) => Backend.query('AccountStatus', { accountId }))
/** Kept, so that opening and closing Settings doesn't ask the agents again. */
export const usageAtom = Atom.family((accountId: AccountId) =>
  Backend.query('AccountUsage', { accountId }).pipe(Atom.keepAlive),
)
export const savedResetsAtom = Atom.family((accountId: AccountId) => Backend.query('ReadSavedResets', { accountId }))
export const healthAtom = Backend.query('ReadHealth', undefined)
export const dailyUsageAtom = Backend.query('ReadUsage', undefined)
export const threadUsageAtom = Atom.family((threadId: ThreadId) => Backend.query('ReadThreadUsage', { threadId }))
/** Only read while it is shown: it changes at every step. */
export const contextPartsAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime
    .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchContextParts', { threadId })))))
    .pipe(Atom.setIdleTTL(0)),
)
export const projectContextAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('ReadProjectContext', { projectId }),
)
/** Look it up by the same object each time. */
export const docAtom = Atom.family((doc: SharedDoc) => Backend.query('ReadDoc', { doc }))
/** These four are read anew each time they are shown, as agents and editors write them too. */
export const memoryAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('ListMemory', { projectId }).pipe(Atom.setIdleTTL(0)),
)
export const unopenedAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('ListUnopened', { projectId }).pipe(Atom.setIdleTTL(0)),
)
export const claudesMemoryAtom = Atom.family((projectId: ProjectId) =>
  Backend.query('FindClaudesMemory', { projectId }).pipe(Atom.setIdleTTL(0)),
)
export const mcpServersAtom = Backend.query('ListMcpServers', undefined).pipe(Atom.setIdleTTL(0))
export const sharedSkillsAtom = Backend.query('ListSharedSkills', undefined)
export const schedulesAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchSchedules', undefined)))),
)
export const followUpsAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFollowUps', undefined)))),
)
export const lookoutsAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchLookouts', undefined)))),
)
export const setAsideAtom = Backend.runtime.atom(
  Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchSetAside', undefined)))),
)
/** The chats in which something is still to happen by itself. Null while that isn't known. */
export const expectingAtom = Atom.make((get): ReadonlySet<ThreadId> | null => {
  const [followUps, lookouts] = [get(followUpsAtom), get(lookoutsAtom)]
  if (!AsyncResult.isSuccess(followUps) || !AsyncResult.isSuccess(lookouts)) return null
  const looking = lookouts.value.filter(({ next }) => next !== null)
  return new Set([...followUps.value, ...looking].map(({ threadId }) => threadId))
})
/**
 * Signs in for as long as something shows it, and no longer waits once done. Not kept after that: the next sign-in
 * would seem to be done already.
 */
export const signInAtom = Atom.family((accountId: AccountId) =>
  Backend.runtime
    .atom(
      Stream.unwrap(Backend.use((client) => Effect.succeed(client('SignIn', { accountId })))).pipe(
        Stream.scan(
          (): { readonly link: string | null; readonly rejected: string | null } => ({ link: null, rejected: null }),
          (now, step) => (step._tag === 'Link' ? { ...now, link: step.url } : { ...now, rejected: step.reason }),
        ),
      ),
    )
    .pipe(Atom.setIdleTTL(0)),
)

export const preferencesAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPreferences', undefined)))))
  .pipe(Atom.keepAlive)
export const searchAtom = Atom.family((query: string) => Backend.query('SearchChats', { query }))
/** Not kept: what is brought in is no longer among these, and who types on doesn't wait for the words before. */
export const elsewhereAtom = Atom.family((query: string) =>
  Backend.runtime
    .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('SearchElsewhere', { query })))))
    .pipe(Atom.setIdleTTL(0)),
)

export type Call<A = unknown> = (client: Backend['Service']) => Effect.Effect<A, { readonly message: string }>

/** Runs any request. Not through an atom: that tells of all requests under way as one, so each would end as another did. */
export const send = <A>(registry: AtomRegistry.AtomRegistry, request: Call<A>) =>
  AtomRegistry.getResult(registry, Backend.runtime).pipe(
    Effect.flatMap((backend) => Effect.provide(Backend.use(request), backend)),
    (sent) => Effect.runPromiseExit(sent, { scheduler: registry.scheduler }),
  )
