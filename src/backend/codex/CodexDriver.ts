import { Effect, Layer, RcMap, Schema, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { ApprovalId } from '../../shared/domain.ts'
import type { AgentProcesses } from '../AgentProcesses.ts'
import { ProviderDriver, ProviderError, type ProviderEvent, type Session } from '../Driver.ts'
import { agentEnv, LoginEnv } from '../LoginEnv.ts'
import * as SharedContext from '../SharedContext.ts'
import * as AppServer from './AppServer.ts'
import { threadParams, translateServers } from './config.ts'
import { locate } from './locate.ts'
import { type Ask, translateNotification, translateRequest } from './translate.ts'

const Account = Schema.Struct({ account: Schema.NullOr(Schema.Unknown), requiresOpenaiAuth: Schema.Boolean })
const ThreadStarted = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) })
const Turn = Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) })
const isTurn = Schema.is(Turn)

/** Opens one conversation on a running app-server. */
export const openSession = Effect.fnUntraced(function* (
  server: AppServer.AppServer,
  params: object,
  resume: string | null,
  notices: ReadonlyArray<string>,
) {
  const { account, requiresOpenaiAuth } = yield* server.request('account/read', { refreshToken: false }, Account)
  if (account === null && requiresOpenaiAuth)
    return yield* new ProviderError({
      message: 'Codex is not signed in. Sign in with the ChatGPT app or `codex login`.',
    })

  const { thread } = yield* resume === null
    ? server.request('thread/start', params, ThreadStarted)
    : server.request('thread/resume', { ...params, threadId: resume, excludeTurns: true }, ThreadStarted)

  const incoming = yield* server.subscribe(thread.id)
  const asks = new Map<ApprovalId, { readonly ask: Ask; readonly requestId: number | string }>()
  let turnId: string | null = null

  const translate = Effect.fnUntraced(function* (message: AppServer.Incoming) {
    if (message._tag === 'Request') {
      const outcome = translateRequest(message)
      if (outcome._tag === 'Ask') {
        asks.set(outcome.approval.id, { ask: outcome, requestId: message.id })
        return { _tag: 'ApprovalRequested', approval: outcome.approval } satisfies ProviderEvent
      }
      yield* server.reply(message.id, outcome.reply)
      return { _tag: 'Notice', text: outcome.notice } satisfies ProviderEvent
    }
    if (isTurn(message.params)) {
      const { id } = message.params.turn
      if (message.method === 'turn/started') turnId = id
      if (message.method === 'turn/completed' && turnId === id) turnId = null
    }
    const event = translateNotification(message.method, message.params)
    if (event?._tag === 'ApprovalResolved') asks.delete(event.id)
    return event
  })

  return {
    providerThreadId: thread.id,
    events: Stream.fromIterable(notices.map((text): ProviderEvent => ({ _tag: 'Notice', text }))).pipe(
      Stream.concat(
        incoming.pipe(
          Stream.mapEffect(translate),
          Stream.filter((event) => event !== null),
        ),
      ),
    ),
    sendTurn: (text) =>
      server
        .request('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] }, Turn)
        .pipe(
          Effect.map(({ turn }) => {
            turnId = turn.id
          }),
        ),
    interrupt: Effect.suspend(() =>
      turnId === null
        ? Effect.void
        : Effect.asVoid(server.request('turn/interrupt', { threadId: thread.id, turnId }, Schema.Unknown)),
    ),
    respond: (id, decision) =>
      Effect.suspend(() => {
        const waiting = asks.get(id)
        if (!waiting) return Effect.void
        asks.delete(id)
        return server.reply(waiting.requestId, waiting.ask.answer(decision))
      }),
  } satisfies Session
})

export const layer = Layer.effect(
  ProviderDriver,
  Effect.gen(function* () {
    const env = yield* LoginEnv
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | AgentProcesses>()

    // One process per project. The variables it needs are part of the key, because a running process can't get new ones.
    const servers = yield* RcMap.make({
      lookup: (key: string) =>
        Effect.gen(function* () {
          const [cwd, needs] = JSON.parse(key) as [string, Array<string>]
          const binary = yield* locate(env)
          const transport = yield* AppServer.spawnTransport(binary, cwd, agentEnv(env, needs))
          return yield* AppServer.make(transport)
        }).pipe(Effect.provideContext(services)),
    })

    return ProviderDriver.of({
      start: Effect.fn('CodexDriver.start')(function* ({ cwd, resume }) {
        const context = yield* SharedContext.load(cwd).pipe(Effect.provideContext(services))
        const mcp = translateServers(context.mcpServers, env)
        const key = JSON.stringify([cwd, [...new Set(mcp.needs)].sort()])
        const server = yield* RcMap.get(servers, key)
        return yield* openSession(server, threadParams(cwd, context, mcp.config), resume, mcp.notices)
      }),
    })
  }),
)
