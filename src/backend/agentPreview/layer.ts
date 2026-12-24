import { randomUUID } from 'node:crypto'
import { Context, Effect, Fiber, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import type { PageAction, PageAnswer, PageReply, PageRequest } from '../../shared/agentPage.ts'
import type { Place, ThreadId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { AgentPreviewRpc } from '../../shared/rpc/agentPreview.ts'
import type { Server } from '../../shared/rpc/terminal.ts'
import { Images } from '../Images.ts'
import { Preferences } from '../Preferences.ts'
import { Threads } from '../Threads.ts'
import { AgentPreview } from './access.ts'
import { startMcpServer, type ToolResult } from './mcpServer.ts'
import { asData, LISTED, makeTools, outdated, type Visitor } from './tools.ts'

type Tools = ReturnType<typeof makeTools>

/** Longer than anything in a page may take. */
const MAIN_ANSWERS_WITHIN = '90 seconds'

/** The pages, which the main process has, and the tools for them once `agentPreviewHandlers` has made those. */
class AgentPages extends Context.Service<
  AgentPages,
  {
    readonly at: SubscriptionRef.SubscriptionRef<ReadonlyMap<ThreadId, string>>
    readonly ask: (thread: ThreadId, action: PageAction) => Effect.Effect<PageAnswer, Rejected>
    readonly close: (thread: ThreadId) => Effect.Effect<void>
    tools: Tools | null
  }
>()('hearthside/backend/AgentPages') {
  static readonly layer = Layer.effect(
    AgentPages,
    Effect.gen(function* () {
      const at = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, string>>(new Map())
      const waiting = new Map<number, (reply: PageReply['result']) => void>()
      let last = 0
      process.parentPort.on('message', ({ data }: { readonly data: PageReply | string }) => {
        if (typeof data === 'object' && data._tag === 'PageReply') waiting.get(data.request)?.(data.result)
      })
      const tell = (message: PageRequest) => process.parentPort.postMessage(message)
      return {
        at,
        tools: null,
        ask: Effect.fnUntraced(function* (threadId, action) {
          const request = ++last
          const result = yield* Effect.callback<PageReply['result']>((resume) => {
            waiting.set(request, (result) => resume(Effect.succeed(result)))
            tell({ _tag: 'AgentPage', request, threadId, action })
          }).pipe(
            Effect.timeoutOrElse({
              duration: MAIN_ANSWERS_WITHIN,
              orElse: () => new Rejected({ message: 'The page did not answer in time.' }),
            }),
            Effect.ensuring(Effect.sync(() => waiting.delete(request))),
          )
          if ('error' in result)
            return yield* new Rejected({
              message: result.notes.length === 0 ? result.error : `${result.error}\n${asData(result.notes)}`,
            })
          yield* SubscriptionRef.update(at, (all) => new Map(all).set(threadId, result.answer.url))
          return result.answer
        }),
        close: (threadId) =>
          Effect.andThen(
            Effect.sync(() => tell({ _tag: 'CloseAgentPage', threadId })),
            SubscriptionRef.update(at, (all) => new Map([...all].filter(([id]) => id !== threadId))),
          ),
      }
    }),
  )
}

const access = Layer.effect(
  AgentPreview,
  Effect.gen(function* () {
    const pages = yield* AgentPages
    const preferences = yield* Preferences
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context())
    // Nothing listens until an agent starts that may use it.
    const server = yield* Effect.cached(
      Effect.acquireRelease(Effect.promise(startMcpServer), ({ stop }) => Effect.sync(stop)).pipe(
        Effect.provideService(Scope.Scope, scope),
      ),
    )

    const call = (visitor: Visitor, name: string, input: unknown, stopped: AbortSignal) =>
      new Promise<ToolResult>((resolve) => {
        const fail = (text: string) => resolve({ content: [{ type: 'text', text }], isError: true })
        if (!pages.tools) return fail('The preview is not ready yet.')
        const working = run(pages.tools(visitor, name, input))
        stopped.addEventListener('abort', () => run(Fiber.interrupt(working)))
        working.addObserver((exit) => (exit._tag === 'Success' ? resolve(exit.value) : fail('It was stopped.')))
      })

    return {
      isOn: (project) => Effect.map(preferences.current, ({ preview }) => !preview.withoutAgents.includes(project)),
      admit: Effect.fnUntraced(function* (thread) {
        const { admit, url } = yield* server
        const visitor: Visitor = { thread, trusted: false, turn: yield* Semaphore.make(1) }
        const { token } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            admit({ tools: LISTED, call: (name, input, stopped) => call(visitor, name, input, stopped) }),
          ),
          ({ dismiss }) => Effect.andThen(Effect.sync(dismiss), pages.close(thread.id)),
        )
        return { url, token }
      }),
    }
  }),
)
/** Needs Electron's main process. */
export const layer = access.pipe(Layer.provideMerge(AgentPages.layer))

export const agentPreviewHandlers = Effect.fnUntraced(function* (
  watchServers: (of: { readonly place: Place }) => Stream.Stream<ReadonlyArray<Server>>,
) {
  const pages = yield* AgentPages
  const threads = yield* Threads
  const images = yield* Images
  const { isOn } = yield* AgentPreview
  const serversAt = (place: Place) =>
    Stream.runHead(watchServers({ place })).pipe(
      Effect.timeoutOption('5 seconds'),
      Effect.map((found) => Option.getOrElse(Option.flatten(found), () => [])),
    )

  pages.tools = makeTools({
    isOn: ({ projectId }) => isOn(projectId),
    page: pages.ask,
    servers: Effect.fnUntraced(function* ({ id, projectId }) {
      const own = yield* serversAt({ projectId, threadId: id })
      const { worktree } = yield* threads.findThread(id)
      // What runs in the project's folder shows the changes of a chat that works there too.
      return own.length > 0 || worktree !== null ? own : yield* serversAt({ projectId, threadId: null })
    }),
    mustAsk: (id) => Effect.map(threads.findThread(id), ({ permission, planning }) => permission === 'ask' || planning),
    ask: threads.askUser,
    show: threads.putItem,
    keep: Effect.fnUntraced(function* (id, base64) {
      const old = outdated((yield* threads.peek(id))?.items ?? [])
      const added = yield* images.add(id, base64)
      if (old !== undefined) yield* images.remove(id, old)
      return added
    }),
    newId: randomUUID,
  })
  return AgentPreviewRpc.of({
    WatchAgentPage: ({ threadId }) =>
      SubscriptionRef.changes(pages.at).pipe(
        Stream.map((all) => all.get(threadId) ?? null),
        Stream.changes,
      ),
  })
})
