import { Effect, Layer, Scope } from 'effect'
import type { ThreadId } from '../../shared/domain.ts'
import { AppTools } from './access.ts'
import { type Client, startMcpServer } from './mcpServer.ts'

export const layer = Layer.effect(
  AppTools,
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    // Nothing listens until an agent starts.
    const server = yield* Effect.cached(
      Effect.acquireRelease(Effect.promise(startMcpServer), ({ stop }) => Effect.sync(stop)).pipe(
        Effect.provideService(Scope.Scope, scope),
      ),
    )
    let served: { readonly tools: Client['tools']; readonly call: (thread: ThreadId) => Client['call'] } | null = null
    return {
      serve: (tools, call) => {
        served = { tools, call }
      },
      admit: Effect.fnUntraced(function* (thread) {
        if (served === null) return null
        const { admit, url } = yield* server
        const client = { tools: served.tools, call: served.call(thread) }
        const { token } = yield* Effect.acquireRelease(
          Effect.sync(() => admit(client)),
          ({ dismiss }) => Effect.sync(dismiss),
        )
        return { url, token }
      }),
    }
  }),
)
