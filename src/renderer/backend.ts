import { BrowserWorker } from '@effect/platform-browser'
import { Effect, Layer, Stream } from 'effect'
import { Atom, AtomRpc } from 'effect/reactivity'
import { RpcClient } from 'effect/rpc'
import type { Bridge } from '../preload/index.ts'
import type { ProjectId, Provider, ThreadId } from '../shared/domain.ts'
import { BackendRpc } from '../shared/rpc.ts'
import * as Transcript from '../shared/transcript.ts'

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

export class Backend extends AtomRpc.Service<Backend>()('working-title/renderer/Backend', {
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

export const workspaceAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchWorkspace', undefined)))))
  .pipe(Atom.keepAlive)

export const transcriptAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(
    Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchThread', { threadId })))).pipe(
      Stream.scan(() => Transcript.empty, Transcript.apply),
      // Skip the seed: the first real state is the snapshot.
      Stream.drop(1),
    ),
  ),
)

const modelsOf = (provider: Provider) =>
  Atom.family((projectId: ProjectId) =>
    Backend.runtime.atom(Backend.use((client) => client('ListModels', { projectId, provider }))),
  )
export const modelsAtom = { codex: modelsOf('codex'), claude: modelsOf('claude') }

export type Call = (client: Backend['Service']) => Effect.Effect<unknown, { readonly message: string }>

/** Runs any request. Concurrent, because by default a second call would cancel the first. */
export const callAtom = Backend.runtime.fn((call: Call) => Backend.use(call), { concurrent: true }).pipe(Atom.keepAlive)
