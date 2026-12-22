import { Effect, Layer, RcMap, Schema, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { ApprovalId, ItemId } from '../../shared/domain.ts'
import type { AgentProcesses } from '../AgentProcesses.ts'
import { ProviderDriver, ProviderError, type ProviderEvent, type Session } from '../Driver.ts'
import { agentEnv, LoginEnv } from '../LoginEnv.ts'
import * as SharedContext from '../SharedContext.ts'
import * as AppServer from './AppServer.ts'
import { type ThreadParams, threadParams, translateServers } from './config.ts'
import { locate } from './locate.ts'
import { type Ask, type FileChanges, translateNotification, translateRequest } from './translate.ts'

const Account = Schema.Struct({ account: Schema.NullOr(Schema.Unknown), requiresOpenaiAuth: Schema.Boolean })
const ThreadStarted = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) })
const Turn = Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) })
const isTurn = Schema.is(Turn)

const CLASH = /mcp_servers\.([\w-]+)/

/** Opens one conversation on a running app-server. */
export const openSession = Effect.fnUntraced(function* (
  server: AppServer.AppServer,
  params: ThreadParams,
  resume: string | null,
  notices: ReadonlyArray<string>,
) {
  const scope = yield* Effect.scope
  const { account, requiresOpenaiAuth } = yield* server.request('account/read', { refreshToken: false }, Account)
  if (account === null && requiresOpenaiAuth)
    return yield* new ProviderError({
      message: 'Codex is not signed in. Sign in with the ChatGPT app or `codex login`.',
    })

  const startThread = (config: ThreadParams['config']) =>
    resume === null
      ? server.request('thread/start', { ...params, config }, ThreadStarted)
      : server.request('thread/resume', { ...params, config, threadId: resume, excludeTurns: true }, ThreadStarted)

  // Codex merges our MCP servers into its own config field by field, and refuses to start when the same name ends up
  // as both a command and a URL. Its own entry wins then.
  const clashes: Array<string> = []
  const openThread = (config: ThreadParams['config']): ReturnType<typeof startThread> =>
    Effect.catchTag(startThread(config), 'ProviderError', (error) => {
      const name = CLASH.exec(error.message)?.[1]
      if (name === undefined || !(name in config.mcp_servers)) return Effect.fail(error)
      clashes.push(`MCP server "${name}" from mcp.json skipped: Codex has a different one with that name.`)
      const { [name]: _, ...mcp_servers } = config.mcp_servers
      return openThread({ ...config, mcp_servers })
    })
  const { thread } = yield* openThread(params.config)

  const incoming = yield* server.subscribe(thread.id)
  const asks = new Map<ApprovalId, { readonly ask: Ask; readonly requestId: number | string }>()
  const changes = new Map<ItemId, FileChanges>()
  let turnId: string | null = null
  let stopWanted = false

  const stop = (id: string) =>
    server.request('turn/interrupt', { threadId: thread.id, turnId: id }, Schema.Unknown).pipe(
      Effect.asVoid,
      // A Codex that can't even answer this is stuck, and killing it is the only way to stop the turn.
      Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => server.kill }),
    )

  const onRequest = Effect.fnUntraced(function* (message: Extract<AppServer.Incoming, { _tag: 'Request' }>) {
    const outcome = translateRequest(message, changes)
    if (outcome._tag === 'Refuse') {
      yield* server.reply(message.id, outcome.reply)
      return { _tag: 'Notice', text: outcome.notice } satisfies ProviderEvent
    }
    if (turnId === null) {
      yield* server.reply(message.id, outcome.answer('decline'))
      return {
        _tag: 'Notice',
        text: `Declined a request from a subagent that outlived its turn. ${outcome.approval.title}`,
      } satisfies ProviderEvent
    }
    asks.set(outcome.approval.id, { ask: outcome, requestId: message.id })
    return { _tag: 'ApprovalRequested', approval: outcome.approval } satisfies ProviderEvent
  })

  const translate = Effect.fnUntraced(function* (message: AppServer.Incoming) {
    if (message._tag === 'Request') return yield* onRequest(message)
    const event = translateNotification(message.method, message.params)
    if (event?._tag === 'ItemUpdated' && event.item.content._tag === 'FileChange')
      changes.set(event.item.id, event.item.content.changes)
    if (event?._tag === 'ApprovalResolved') asks.delete(event.id)
    // A subagent's own work is not shown, only what it needs the user for.
    else if (message.subagent) return null

    if (event?._tag === 'TurnStarted' && isTurn(message.params)) {
      // Only now: `turn/interrupt` fails between the answer to `turn/start` and this message.
      turnId = message.params.turn.id
      if (stopWanted) yield* Effect.forkIn(Effect.ignore(stop(turnId)), scope)
    }
    if (event?._tag === 'TurnEnded') {
      turnId = null
      changes.clear()
      // Only subagents can still be waiting here.
      for (const { ask, requestId } of asks.values()) yield* server.reply(requestId, ask.answer('decline'))
      asks.clear()
    }
    return event
  })

  return {
    providerThreadId: thread.id,
    events: Stream.fromIterable([...notices, ...clashes].map((text): ProviderEvent => ({ _tag: 'Notice', text }))).pipe(
      Stream.concat(
        incoming.pipe(
          Stream.mapEffect(translate),
          Stream.filter((event) => event !== null),
        ),
      ),
    ),
    sendTurn: (text) =>
      Effect.suspend(() => {
        stopWanted = false
        const input = [{ type: 'text', text, text_elements: [] }]
        return Effect.asVoid(server.request('turn/start', { threadId: thread.id, input }, Schema.Unknown))
      }),
    interrupt: Effect.suspend(() => {
      if (turnId !== null) return stop(turnId)
      stopWanted = true
      return Effect.void
    }),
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
        return yield* openSession(server, threadParams(cwd, context, mcp), resume, mcp.notices)
      }),
    })
  }),
)
