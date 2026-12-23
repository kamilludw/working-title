import { homedir } from 'node:os'
import { Context, Effect, RcMap, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { ApprovalId, ItemId } from '../../shared/domain.ts'
import { AgentProcesses } from '../AgentProcesses.ts'
import type { Home, ProviderDriver, ProviderEvent, Session } from '../Driver.ts'
import { agentEnv, LoginEnv } from '../LoginEnv.ts'
import { CODEX, locate } from '../locate.ts'
import { runSignIn } from '../runSignIn.ts'
import * as SharedContext from '../SharedContext.ts'
import * as AppServer from './AppServer.ts'
import { type ThreadParams, threadParams, translateServers } from './config.ts'
import { listModels, turnSettings } from './models.ts'
import { readStatus, requireSignIn } from './signIn.ts'
import { type Ask, type FileChanges, translateNotification, translateRequest } from './translate.ts'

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
  yield* requireSignIn(server)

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
  /** From sending a message until its turn ends. */
  let open = false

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
      open = false
      changes.clear()
      // Only subagents can still be waiting here.
      for (const { ask, requestId } of asks.values()) yield* server.reply(requestId, ask.answer('decline'))
      asks.clear()
    }
    return event
  })

  // The process may go on serving other threads, and would finish this turn unseen.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const { ask, requestId } of asks.values()) yield* server.reply(requestId, ask.answer('decline'))
      asks.clear()
      if (open && turnId === null)
        yield* incoming.pipe(
          Stream.mapEffect(translate),
          Stream.takeUntil(() => turnId !== null || !open),
          Stream.runDrain,
          Effect.timeout('5 seconds'),
        )
      if (turnId !== null) yield* stop(turnId)
    }).pipe(Effect.ignore),
  )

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
    sendTurn: (text, settings, history) =>
      Effect.suspend(() => {
        stopWanted = false
        open = true
        const texts = history === null ? [text] : [history, text]
        const input = texts.map((part) => ({ type: 'text', text: part, text_elements: [] }))
        return Effect.asVoid(
          server
            .request('turn/start', { threadId: thread.id, input, ...turnSettings(settings) }, Schema.Unknown)
            .pipe(Effect.tapError(() => Effect.sync(() => (open = false)))),
        )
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

export const make = Effect.gen(function* () {
  const env = yield* LoginEnv
  // Not the scope this is made in, or every process would live as long as the app.
  const services = Context.pick(
    ChildProcessSpawner.ChildProcessSpawner,
    AgentProcesses,
  )(yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | AgentProcesses>())

  const envOf = (home: Home, needs: ReadonlyArray<string>) => ({
    ...agentEnv(env, needs),
    ...(home !== null && { CODEX_HOME: home }),
  })

  // One process per project and account. The variables it needs are part of the key, because a running process can't get new ones.
  const servers = yield* RcMap.make({
    lookup: (key: string) =>
      Effect.gen(function* () {
        const [cwd, home, needs] = JSON.parse(key) as [string, Home, Array<string>]
        const binary = yield* locate(CODEX, env)
        const transport = yield* AppServer.spawnTransport(binary, cwd, envOf(home, needs))
        return yield* AppServer.make(transport)
      }).pipe(Effect.provideContext(services)),
  })

  /** Of a process that is not for a project. */
  const accountKey = (home: Home) => JSON.stringify([home ?? homedir(), home, []])

  const connect = Effect.fnUntraced(function* (cwd: string, home: Home) {
    const context = yield* SharedContext.load(cwd).pipe(Effect.provideContext(services))
    const mcp = translateServers(context.mcpServers, env)
    const key = JSON.stringify([cwd, home, [...new Set(mcp.needs)].sort()])
    return { context, mcp, server: yield* RcMap.get(servers, key) }
  })

  return {
    models: Effect.fn('CodexDriver.models')(function* (cwd, home) {
      const { server } = yield* connect(cwd, home)
      return yield* listModels(server, cwd)
    }, Effect.scoped),
    start: Effect.fn('CodexDriver.start')(function* ({ cwd, home, resume }) {
      const { context, mcp, server } = yield* connect(cwd, home)
      return yield* openSession(server, threadParams(cwd, context, mcp), resume, mcp.notices)
    }),
    status: Effect.fn('CodexDriver.status')(function* (home) {
      return yield* readStatus(yield* RcMap.get(servers, accountKey(home)))
    }, Effect.scoped),
    // Not on a running server: that one would keep the login it started with.
    signIn: (home, codes) =>
      Stream.unwrap(
        Effect.map(locate(CODEX, env), (binary) =>
          runSignIn(CODEX.name, { binary, args: ['login'], cwd: home, env: envOf(home, []) }, codes),
        ),
      ).pipe(Stream.provideContext(services)),
    signOut: Effect.fn('CodexDriver.signOut')(function* (home) {
      const server = yield* RcMap.get(servers, accountKey(home))
      yield* server.request('account/logout', undefined, Schema.Unknown)
    }, Effect.scoped),
  } satisfies ProviderDriver
})
