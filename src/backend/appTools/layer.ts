import { Effect, Layer, Scope, Semaphore } from 'effect'
import type { ThreadId } from '../../shared/domain.ts'
import { AppTools } from './access.ts'
import { type Client, startMcpServer } from './mcpServer.ts'

export const layer = (start = startMcpServer) =>
  Layer.effect(
    AppTools,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const starting = yield* Semaphore.make(1)
      let running: Awaited<ReturnType<typeof start>> | null = null
      // Nothing listens until an agent starts. One that couldn't start isn't kept, so the next session tries again.
      const server = Effect.suspend(() =>
        running
          ? Effect.succeed(running)
          : Effect.acquireRelease(Effect.tryPromise(start), ({ stop }) => Effect.sync(stop)).pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.tap((started) =>
                Effect.sync(() => {
                  running = started
                }),
              ),
            ),
      ).pipe(starting.withPermit)
      let served: { readonly tools: Client['tools']; readonly call: (thread: ThreadId) => Client['call'] } | null = null
      return {
        serve: (tools, call) => {
          served = { tools, call }
        },
        admit: Effect.fnUntraced(
          function* (thread) {
            if (served === null) return null
            const { admit, hookUrl, url } = yield* server
            const client = { tools: served.tools, call: served.call(thread) }
            const { answerWith, token } = yield* Effect.acquireRelease(
              Effect.sync(() => admit(client)),
              ({ dismiss }) => Effect.sync(dismiss),
            )
            return { url, token, hook: { url: hookUrl, answerWith } }
          },
          Effect.catch((error) => Effect.as(Effect.logWarning('agents get no tools of the app', error), null)),
        ),
      }
    }),
  )
