import { readFile, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Context, Effect, Exit, Queue, RcMap, Schedule, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { ApprovalId, ItemId, QueuedId } from '../../shared/domain.ts'
import { MAX_KEPT } from '../../shared/images.ts'
import { refusal, refusedBy } from '../../shared/neverRun.ts'
import { AgentProcesses } from '../AgentProcesses.ts'
import { APP_SERVER, type AppAccess, pastProxies } from '../appTools/access.ts'
import { within } from '../awakeTime.ts'
import { askedOnlyInClaude, findClaudeSkills } from '../claude/skills.ts'
import { nestedInstructions } from '../context/nestedInstructions.ts'
import { projectServers } from '../context/projectServers.ts'
import {
  COMPACT,
  type DraftRequest,
  type Home,
  isClearing,
  missingFrom,
  type NeverRules,
  NO_RULES,
  orNotRead,
  type ProviderDriver,
  ProviderError,
  type ProviderEvent,
  type Session,
} from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { imageTypeOf } from '../Images.ts'
import { agentEnv, type Env, LoginEnv, ShellAnswer } from '../LoginEnv.ts'
import { CODEX, locate } from '../locate.ts'
import { tellSignIn, withSignIn } from '../ownSignIn.ts'
import { runSignIn } from '../runSignIn.ts'
import * as SharedContext from '../SharedContext.ts'
import { whoseCode } from '../worktrees/heldBack.ts'
import * as AppServer from './AppServer.ts'
import { rulesForSome, skippedInstructions } from './claudeMd.ts'
import {
  aloneParams,
  draftParams,
  introFor,
  type ThreadParams,
  threadParams,
  translateProjectServers,
  translateServers,
  withAppTools,
} from './config.ts'
import { forkConversation, listConversations, readConversation } from './history.ts'
import { catalogOf, type Runtime, withLevel } from './localModels.ts'
import { effortOf, listModels, turnSettings } from './models.ts'
import { commandAhead, hookArgs, refuse, trustedHooks } from './neverRun.ts'
import { makeRunning } from './running.ts'
import { searchConversations } from './search.ts'
import { sidePrompt } from './sideQuestion.ts'
import { readStatus, requireSignIn } from './signIn.ts'
import { listSkills, messageInput, refusedSkills, withoutRepos } from './skills.ts'
import { makeSubagents } from './subagents.ts'
import {
  type Ask,
  endedCall,
  type FileChanges,
  GOAL_CHANGED,
  isActiveGoal,
  itemId,
  MCP_STATUS,
  makeHalves,
  REROUTED,
  reasonIn,
  SIGNED_OUT,
  tokensUsed,
  translateNotification,
  translateRequest,
  turnIdOf,
  type Unreadable,
  withoutExit,
} from './translate.ts'
import { readUsage, useReset } from './usage.ts'

/** Without text it wanted to use a tool. */
const Sampled = Schema.Struct({ text: Schema.optionalKey(Schema.NullOr(Schema.String)) })

const ThreadStarted = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String }),
  model: Schema.String,
  reasoningEffort: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Turn = Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) })
const isTurn = Schema.is(Turn)
const isInterrupted = Schema.is(Schema.Struct({ turn: Schema.Struct({ status: Schema.Literal('interrupted') }) }))

const Configured = Schema.Struct({
  config: Schema.Struct({
    mcp_servers: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  }),
})

const readConfigured = (server: AppServer.AppServer, cwd: string) =>
  server.request('config/read', { cwd, includeLayers: false }, Configured)

const Summarised = Schema.Struct({
  config: Schema.Struct({ model_reasoning_summary: Schema.optionalKey(Schema.Unknown) }),
})
/** Codex only tells what its model thinks when asked to. What the user's own config says about it wins. */
const withThoughts = (server: AppServer.AppServer, { config, cwd }: ThreadParams) =>
  server.request('config/read', { cwd, includeLayers: false }, Summarised).pipe(
    Effect.map(({ config: { model_reasoning_summary: own = null } }) =>
      own === null ? { ...config, model_reasoning_summary: 'auto' } : config,
    ),
    Effect.orElseSucceed(() => config),
  )

const Writable = Schema.Struct({
  config: Schema.Struct({ sandbox_workspace_write: Schema.Struct({ writable_roots: Schema.Array(Schema.String) }) }),
})
/**
 * Lets Codex also write where the user's own config says, such as a cache: the list that a thread is given replaces that
 * one. Asked without the folder, or a project's config could widen it.
 */
const withOwnFolders = (server: AppServer.AppServer, params: ReturnType<typeof threadParams>) =>
  server.request('config/read', { includeLayers: false }, Writable).pipe(
    Effect.map(({ config }) => config.sandbox_workspace_write.writable_roots.filter((folder) => isAbsolute(folder))),
    Effect.orElseSucceed(() => []),
    Effect.map((own) => {
      const { writable_roots } = params.config.sandbox_workspace_write
      const all = [...new Set([...own, ...writable_roots])]
      return { ...params, config: { ...params.config, sandbox_workspace_write: { writable_roots: all } } }
    }),
  )

/** A message that `turn/steer` gave the turn, which Codex says once its model gets it. */
const Steered = Schema.Struct({
  item: Schema.Struct({ type: Schema.Literal('userMessage'), clientId: Schema.String }),
})
const isSteered = Schema.is(Steered)
const isCompaction = Schema.is(Schema.Struct({ item: Schema.Struct({ type: Schema.Literal('contextCompaction') }) }))

const Viewed = Schema.Struct({ item: Schema.Struct({ type: Schema.Literal('imageView'), path: Schema.String }) })
const isViewed = Schema.is(Viewed)
/** In base64, as Codex only names the file. Nothing when that is gone by now, or too large to keep. */
const pictureAt = (path: string) =>
  Effect.tryPromise(async () => {
    const file = await stat(path)
    // Anything else, such as a pipe, could keep the chat waiting.
    return file.isFile() && file.size <= MAX_KEPT ? [await readFile(path, 'base64')] : []
  }).pipe(Effect.orElseSucceed(() => []))

const isShortening = (text: string) => /^\/compact(\s|$)/.test(text)
/** What goes only between two turns. */
const isOwnCommand = (text: string) => isShortening(text) || isClearing(text)

const GOAL_ENDED =
  'Codex’s goal was stopped too, so it won’t go on by itself. To change that, write “Set the goal again and go on.”'

const CLASH = /mcp_servers\.([\w-]+)/

/** Opens one conversation on a running app-server. */
export const openSession = Effect.fnUntraced(function* (
  server: AppServer.AppServer,
  params: ThreadParams,
  resume: string | null,
  notices: ReadonlyArray<string>,
  /** Goes before the first message. */
  intro: ReadonlyArray<string> = [],
  leavesOut = false,
  neverRules: NeverRules = NO_RULES,
  /** What lets the app decide on its commands. Null when nothing does. */
  hook: AppAccess['hook'] | null = null,
) {
  const scope = yield* Effect.scope
  const hasPlan = 'model_provider' in params.config ? false : yield* requireSignIn(server)
  // Without a plan, OpenAI or another service may refuse the whole turn for it.
  const config = hasPlan && !params.ephemeral ? yield* withThoughts(server, params) : params.config

  const endGoal = (threadId: string) =>
    server
      .request('thread/goal/clear', { threadId }, Schema.Unknown)
      .pipe(Effect.timeout('5 seconds'), Effect.as(GOAL_ENDED))
  // Codex would go on with it as soon as the conversation is back, beside the message that brings it back.
  const cutOff =
    resume === null
      ? []
      : yield* server.request('thread/goal/get', { threadId: resume }, Schema.Unknown).pipe(
          Effect.flatMap((it) =>
            isActiveGoal(it) ? Effect.map(endGoal(resume), (text) => [text]) : Effect.succeed([]),
          ),
          // An older Codex has no goals.
          Effect.orElseSucceed(() => []),
        )

  const startThread = (config: ThreadParams['config']) =>
    resume === null
      ? server.request('thread/start', { ...params, config }, ThreadStarted)
      : server
          .request(
            'thread/resume',
            // The conversation keeps the folders it could write to, also one that has become a link since: Codex runs
            // nothing then. With this it only has those of now.
            { ...params, config, threadId: resume, excludeTurns: true, runtimeWorkspaceRoots: [params.cwd] },
            ThreadStarted,
          )
          .pipe(
            Effect.mapError(
              ({ message }) => new ProviderError({ message, isLost: message.includes('no rollout found') }),
            ),
          )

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
  const { model, reasoningEffort = null, thread } = yield* openThread(config)

  const incoming = yield* server.subscribe(thread.id)
  const asks = new Map<ApprovalId, { readonly ask: Ask; readonly requestId: number | string }>()
  /** Those that Codex has only from us. Its own command to sign in knows the others. */
  const ourServers = readConfigured(server, params.cwd).pipe(
    Effect.map(({ config }) => Object.keys(params.config.mcp_servers).filter((name) => !config.mcp_servers?.[name])),
    Effect.orElseSucceed(() => []),
  )
  const changes = new Map<ItemId, FileChanges>()
  let modelNow = model
  const subagents = makeSubagents(() => modelNow)
  const halfBefore = makeHalves()
  const running = makeRunning(server, thread.id, scope, (threadId) =>
    Effect.andThen(
      tell(`Codex didn’t stop its subagent “${subagents.nameOf(threadId)}”. It may still be working.`),
      conclude,
    ),
  )
  let turnId: string | null = null
  /** Also once that is over. */
  let newestTurn: string | null = null
  let stopWanted = false
  let hasGoal = false
  /** Not once Codex made the conversation shorter: the introduction is gone with the messages. */
  let introduced = false
  /** Whether Codex has nothing of the conversation yet. */
  let isBlank = resume === null
  /** Codex keeps the mode for later turns. That of an old conversation is unknown. */
  let mayPlan = resume !== null
  /** From sending a message, or from a turn that Codex begins by itself, until that ends. */
  let open = false
  /** How many of these are over. */
  let ended = 0
  /** The end of a turn that isn't over yet: a goal is about to begin the next, or subagents still work. */
  let held: ProviderEvent | null = null
  let awaitsGoal = false
  /** While Stop ends the subagents after the turn. */
  let isEnding = false
  /**
   * What the turn was given and has not read. `sending`: Codex has not answered yet. `taken`: it goes to the next turn
   * unless this one still reads it. `beginning`: a turn is about to begin with it.
   */
  const given = new Map<
    QueuedId,
    { readonly input: ReadonlyArray<object>; readonly at: 'sending' | 'taken' | 'beginning' }
  >()
  const withThat = (at: 'taken' | 'beginning') => [...given].filter(([, message]) => message.at === at)

  const give = (id: QueuedId, input: ReadonlyArray<object>, expectedTurnId: string) =>
    server.request(
      'turn/steer',
      { threadId: thread.id, clientUserMessageId: id, input, expectedTurnId },
      Schema.Unknown,
    )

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
    if (!open) {
      yield* server.reply(message.id, outcome.answer('decline'))
      return {
        _tag: 'Notice',
        text: `Declined a request from a subagent that outlived its turn. ${outcome.approval._tag === 'Action' ? outcome.approval.title : ''}`,
      } satisfies ProviderEvent
    }
    asks.set(outcome.approval.id, { ask: outcome, requestId: message.id })
    return {
      _tag: 'ApprovalRequested',
      approval: outcome.approval,
      command: outcome.command ?? null,
    } satisfies ProviderEvent
  })

  /** Of each kind that can't be read once in the log, and only the first that the chat lacks also there. */
  const unread = new Set<string>()
  let isGapTold = false
  const readable = Effect.fnUntraced(function* (event: ProviderEvent | Unreadable | null, isMain: boolean) {
    if (event?._tag !== 'Unreadable') return event
    const { isMissed, what } = event
    if (!unread.has(what))
      yield* Effect.logWarning(`Codex ${server.version ?? ''} said something that can’t be read: ${what}`)
    unread.add(what)
    if (!isMissed || !isMain || isGapTold) return null
    isGapTold = true
    return { _tag: 'Notice', text: missingFrom(CODEX.name) } satisfies ProviderEvent
  })

  /** What was said about another model. Codex can tell it in every turn. */
  const rerouted = new Set<string>()

  /** What the app itself has to say. */
  const own = yield* Queue.make<ProviderEvent>()
  const tell = (text: string) => Queue.offer(own, { _tag: 'Notice', text })

  hook?.answerWith(async (input) => {
    const ahead = commandAhead(input)
    if (ahead === null) return {}
    const { agent_id: by, tool_input, tool_use_id, turn_id } = ahead
    const { command } = tool_input
    const rule = refusedBy(await Effect.runPromise(neverRules), command)
    if (rule === null) return {}
    // Codex says nothing of a command that it didn't run.
    const content = { _tag: 'Command', command, output: refusal(rule, 'Your') } as const
    const refused = (status: 'running' | 'declined') =>
      ({ _tag: 'ItemUpdated', item: { id: itemId(turn_id, tool_use_id), status, content } }) as const
    // Of a subagent only what it begins is shown.
    const event = by === undefined ? refused('declined') : subagents.did({ threadId: by }, refused('running'))
    if (event && open) Queue.offerUnsafe(own, event)
    return refuse(refusal(rule, 'The user’s'))
  })
  let isWarned = false
  const warn = Effect.gen(function* () {
    if (isWarned || (yield* neverRules).length === 0) return
    isWarned = true
    yield* tell('This chat’s agent can’t be held to the commands that you said never to run.')
  })

  const stopGoal = Effect.suspend(() => {
    if (!hasGoal) return Effect.void
    hasGoal = false
    return endGoal(thread.id).pipe(
      Effect.flatMap(tell),
      Effect.catch(({ message }) => Effect.logWarning(`Codex did not end its goal: ${message}`)),
    )
  })
  /** Ends the turn, and what still waits for it. */
  const over = Effect.suspend(() => {
    turnId = null
    held = null
    awaitsGoal = false
    open = false
    ended++
    given.clear()
    changes.clear()
    running.leave()
    // Only subagents can still be waiting here.
    const left = [...asks.values()]
    asks.clear()
    return Effect.forEach(left, ({ ask, requestId }) => server.reply(requestId, ask.answer('decline')))
  })
  /** The held end, once nothing is left to wait for. A message that was only taken is sent anew after it. */
  const due = Effect.suspend(() => {
    const end = held
    const isGoing = isEnding || awaitsGoal || running.hasSubagents()
    if (end === null || isGoing || [...given.values()].some(({ at }) => at !== 'taken')) return Effect.succeed(null)
    return Effect.as(over, end)
  })
  const conclude: Effect.Effect<void> = Effect.flatMap(due, (end) => (end ? Queue.offer(own, end) : Effect.void))

  const isWithSubagents = () => held !== null && !awaitsGoal && !isEnding && running.hasSubagents()
  /** While only subagents work, no turn can take a message, so it begins one. */
  const begin = (id: QueuedId, input: ReadonlyArray<object>) =>
    Effect.suspend(() => {
      given.set(id, { input, at: 'beginning' })
      return server.request('turn/start', { threadId: thread.id, clientUserMessageId: id, input }, Schema.Unknown)
    }).pipe(
      Effect.tapError(() =>
        Effect.suspend(() => {
          given.delete(id)
          return conclude
        }),
      ),
    )
  const beginMissed = Effect.suspend(() =>
    Effect.forEach(withThat('taken'), ([id, { input }]) =>
      // The first of them may have begun a turn by now, which is given the others.
      Effect.suspend(() => (isWithSubagents() && given.has(id) ? Effect.ignore(begin(id, input)) : Effect.void)),
    ),
  )
  const withoutGoal = Effect.suspend(() => {
    awaitsGoal = false
    return Effect.andThen(Effect.forkIn(beginMissed, scope), conclude)
  })
  const hold = (end: ProviderEvent) =>
    Effect.suspend(() => {
      turnId = null
      held = end
      for (const [id] of withThat('beginning')) given.delete(id)
      if (!hasGoal) return withoutGoal
      awaitsGoal = true
      return Effect.asVoid(
        Effect.suspend(() => (held === end ? withoutGoal : Effect.void)).pipe(
          Effect.delay('3 seconds'),
          Effect.forkIn(scope),
        ),
      )
    })

  const translate = Effect.fnUntraced(function* (message: AppServer.Incoming) {
    if (message._tag === 'Request') return yield* onRequest(message)
    const begun = running.hear(message)
    // Codex can tell of a subagent only after the turn that Stop ended.
    if (begun !== null && stopWanted && turnId === null) yield* Effect.forkIn(running.endSubagent(begun), scope)
    const isSignedOut = message.method === MCP_STATUS && JSON.stringify(message.params).includes(SIGNED_OUT)
    const told = translateNotification(message.method, message.params, isSignedOut ? yield* ourServers : [], params.cwd)
    const event = yield* readable(told, !message.subagent)
    if (message.method === 'item/started' && event?._tag === 'ItemUpdated' && event.item.content._tag === 'Command') {
      // The hook gave no answer, or Codex went on without it.
      if (refusedBy(yield* neverRules, event.item.content.command)) yield* warn
    }
    if (event?._tag === 'ItemUpdated' && event.item.content._tag === 'FileChange')
      changes.set(event.item.id, event.item.content.changes)
    if (event?._tag === 'ApprovalResolved') asks.delete(event.id)
    else if (message.subagent) return open ? subagents.did(message.params, event) : null
    if (message.method === 'item/completed' && isSteered(message.params)) {
      const id = message.params.item.clientId as QueuedId
      given.delete(id)
      return { _tag: 'Steered', id } satisfies ProviderEvent
    }
    if (message.method === GOAL_CHANGED || message.method === 'thread/goal/cleared') {
      hasGoal = isActiveGoal(message.params)
      if (!hasGoal) yield* withoutGoal
    }
    const named = subagents.named(message.params)
    if (named) return named

    if (event?._tag === 'ItemUpdated' && message.method === 'item/completed' && isViewed(message.params)) {
      const seen = yield* pictureAt(message.params.item.path)
      return { ...event, ...(seen.length > 0 && { seen }) }
    }
    if (event?._tag === 'Notice' && message.method === REROUTED) {
      if (rerouted.has(event.text)) return null
      rerouted.add(event.text)
    }
    if (event?._tag === 'TurnStarted' && isTurn(message.params)) {
      // Only now: `turn/interrupt` fails between the answer to `turn/start` and this message.
      turnId = newestTurn = message.params.turn.id
      open = true
      if (stopWanted) yield* Effect.forkIn(Effect.ignore(stop(turnId)), scope)
      if (held !== null) {
        held = null
        awaitsGoal = false
        const next = turnId
        // One that can't be given now goes to the turn after, or is sent once this is over.
        const giveAgain = Effect.forEach(withThat('taken'), ([id, { input }]) => Effect.ignore(give(id, input, next)))
        if (!stopWanted) yield* Effect.forkIn(giveAgain, scope)
        return null
      }
    }
    if (event?._tag === 'TurnEnded') {
      // Before anything says that the turn is over. It may have ended by itself just as the user stopped it.
      const isStopped = stopWanted || isInterrupted(message.params)
      const goesOn = yield* running.endTurn(isStopped)
      const end = { ...event, ...(goesOn.length > 0 && { goesOn }) }
      if (isStopped) yield* stopGoal
      const { failure } = event
      if ((hasGoal || running.hasSubagents()) && failure === null && !isStopped) {
        yield* hold(end)
        return null
      }
      yield* over
      if (failure?.obstacle?._tag === 'SignedOut') {
        // The app has no sign-in for these.
        if ('model_provider' in params.config) return { ...event, failure: { reason: failure.reason } }
        // This process would keep the login that it started with.
        return yield* new ProviderError({ message: failure.reason, isSignedOut: true })
      }
      return end
    }
    if (event?._tag === 'ItemUpdated' && event.item.status !== 'running' && running.wasEnded(event.item.id)) {
      const { content, status } = event.item
      const shown = status === 'failed' ? withoutExit(content) : content
      return { ...event, item: { ...event.item, status: 'interrupted' as const, content: shown } }
    }
    return event
  })

  // Lets Codex note in the conversation that the turn was stopped, before the process ends.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const { ask, requestId } of asks.values()) yield* server.reply(requestId, ask.answer('decline'))
      asks.clear()
      if (open && turnId === null && held === null)
        yield* incoming.pipe(
          Stream.mapEffect(translate),
          Stream.takeUntil(() => turnId !== null || !open),
          Stream.runDrain,
          Effect.timeout('5 seconds'),
        )
      if (turnId !== null) yield* stop(turnId)
    }).pipe(Effect.ignore),
  )

  let told = '[]'
  const leftBehind = (): ProviderEvent | null => {
    const tasks = running.leftBehind()
    if (JSON.stringify(tasks) === told) return null
    told = JSON.stringify(tasks)
    return { _tag: 'BackgroundChanged', tasks }
  }
  // Codex doesn't say when it changes. An older one doesn't know the question.
  const backgroundChanges = Stream.fromSchedule(Schedule.spaced('5 seconds')).pipe(
    Stream.mapEffect(() => Effect.map(running.look, leftBehind)),
    Stream.filter((event) => event !== null),
    Stream.catchTag('ProviderError', () => Stream.empty),
  )

  const inputOf = Effect.fnUntraced(function* (text: string, images: ReadonlyArray<string>) {
    return [
      ...images.map((path) => ({ type: 'localImage', path })),
      // A blank text says nothing, and Codex refuses an empty one.
      ...(text.trim() === '' ? [] : yield* messageInput(server, params.cwd, leavesOut, text, tell)),
    ]
  })

  /** What `/compact` does. Codex takes that only as a request of its own. */
  const shorten = Effect.fnUntraced(function* (
    text: string,
    before: ReadonlyArray<string>,
    images: ReadonlyArray<string>,
  ) {
    if (text.trim() !== '/compact')
      return yield* new ProviderError({ message: 'Send /compact by itself: Codex takes no text with it.' })
    const pictures = yield* Effect.forEach(images, (path) =>
      Effect.map(pictureAt(path), (found) =>
        found.map((data) => ({ type: 'input_image', image_url: `data:${imageTypeOf(path)};base64,${data}` })),
      ),
    )
    const content = [...before.map((text) => ({ type: 'input_text', text })), ...pictures.flat()]
    if (isBlank && content.length === 0) {
      yield* tell('There is nothing to shorten yet.')
      yield* Queue.offer(own, { _tag: 'TurnEnded', failure: null })
      return
    }
    if (content.length > 0) {
      const items = [{ type: 'message', role: 'user', content }]
      yield* server.request('thread/inject_items', { threadId: thread.id, items }, Schema.Unknown)
    }
    isBlank = false
    open = true
    yield* server
      .request('thread/compact/start', { threadId: thread.id }, Schema.Unknown)
      .pipe(Effect.tapError(() => Effect.sync(() => (open = false))))
  })
  const hasOwnCompact = listSkills(server, params.cwd, leavesOut).pipe(
    Effect.map((skills) => skills.some(({ name }) => name === COMPACT.name)),
    Effect.orElseSucceed(() => false),
  )

  return {
    providerThreadId: thread.id,
    events: Stream.fromIterable(
      [...notices, ...cutOff, ...clashes].map((text): ProviderEvent => ({ _tag: 'Notice', text })),
    ).pipe(
      Stream.concat(
        incoming.pipe(
          Stream.mapEffect((message) =>
            Effect.all([
              // First, as an end that was held back comes before the turn that this may start.
              Queue.clear(own),
              message._tag === 'Notification'
                ? readable(tokensUsed(message.method, message.params, resume !== null && !message.subagent), false)
                : Effect.succeed(null),
              Effect.sync(() => (message.subagent ? [] : halfBefore(message.method, message.params))),
              // Before a subagent's are cut to a line.
              Effect.sync(() => {
                const call = message.method === 'item/completed' ? endedCall(message.params, !!message.subagent) : null
                return call && ({ _tag: 'CallEnded', call } as const)
              }),
              translate(message),
              Effect.sync(() => {
                if (message.method !== 'item/completed' || message.subagent || !isCompaction(message.params))
                  return null
                introduced = false
                return { _tag: 'StartedOver', readsMemory: false } as const
              }),
              // A server that the turn began is left behind from now on, and a command that ended no longer runs.
              Effect.sync(() =>
                message.method === 'turn/completed' || message.method === 'item/completed' ? leftBehind() : null,
              ),
              // Its step says first that it is done.
              message.method === 'turn/completed' && message.subagent ? due : Effect.succeed(null),
            ]),
          ),
          Stream.map((events) => events.flat()),
          Stream.flattenIterable,
          Stream.filter((event) => event !== null),
          Stream.merge(backgroundChanges, { haltStrategy: 'left' }),
          Stream.merge(Stream.fromQueue(own), { haltStrategy: 'left' }),
        ),
      ),
    ),
    sendTurn: (text, settings, before, images = [], planning = false) =>
      Effect.gen(function* () {
        stopWanted = false
        modelNow = settings.model ?? model
        if (hook === null) yield* warn
        if (isShortening(text) && !(yield* hasOwnCompact)) return yield* shorten(text, before, images)
        const input = [
          ...[...(introduced ? [] : intro), ...before].map((text) => ({ type: 'text', text, text_elements: [] })),
          ...(yield* inputOf(text, images)),
        ]
        const mode = (planning || mayPlan) && {
          collaborationMode: {
            mode: planning ? 'plan' : 'default',
            // These win from the ones beside it.
            settings: {
              model: settings.model ?? model,
              reasoning_effort: effortOf(settings) ?? reasoningEffort,
              developer_instructions: null,
            },
          },
        }
        mayPlan ||= planning
        open = true
        yield* server
          .request('turn/start', { threadId: thread.id, input, ...turnSettings(settings), ...mode }, Schema.Unknown)
          .pipe(Effect.tapError(() => Effect.sync(() => (open = false))))
        introduced = true
        isBlank = false
      }),
    steer: (id, text, images) =>
      Effect.gen(function* () {
        // The next turn may begin with this very message.
        const expectedTurnId = turnId
        const before = ended
        const refused = new ProviderError({ message: 'Codex can’t take a message now.' })
        if ((expectedTurnId === null && !isWithSubagents()) || isOwnCommand(text)) return yield* refused
        const input = yield* inputOf(text, images)
        // Who sent it knows that the turn is over, and sends it anew.
        if (ended !== before) return yield* refused
        if (expectedTurnId === null) return yield* isWithSubagents() ? begin(id, input) : refused
        given.set(id, { input, at: 'sending' })
        const answer = yield* Effect.exit(give(id, input, expectedTurnId))
        // The turn has read it by now, or is over.
        if (!given.has(id)) return yield* answer
        // The turn ended without it.
        if (isWithSubagents()) return yield* begin(id, input)
        if (Exit.isSuccess(answer)) given.set(id, { input, at: 'taken' })
        else given.delete(id)
        yield* conclude
        return yield* answer
      }),
    interrupt: Effect.suspend(() => {
      stopWanted = true
      if (turnId !== null) return stop(turnId)
      // One that doesn't even begin is stuck too.
      const giveUp = Effect.suspend(() => (stopWanted && open && turnId === null ? server.kill : Effect.void))
      if (held !== null && running.hasSubagents()) {
        isEnding = true
        const end = held
        return stopGoal.pipe(
          Effect.andThen(running.endTurn(true)),
          Effect.andThen(
            Effect.suspend((): Effect.Effect<unknown> => {
              isEnding = false
              // A message has begun a turn meanwhile, which is stopped as it starts.
              if (held !== end || end === null) return Effect.void
              if (withThat('beginning').length > 0) return Effect.delay(giveUp, '5 seconds')
              return Effect.andThen(over, Queue.offer(own, end))
            }),
          ),
          Effect.forkIn(scope),
        )
      }
      return Effect.andThen(Effect.forkIn(Effect.delay(giveUp, '5 seconds'), scope), stopGoal)
    }),
    respond: (id, answer) =>
      Effect.suspend(() => {
        const waiting = asks.get(id)
        if (!waiting) return Effect.void
        asks.delete(id)
        return server.reply(waiting.requestId, waiting.ask.answer(answer))
      }),
    stopTask: running.stop,
    askSide: Effect.fnUntraced(function* (question, earlier) {
      if (newestTurn === null) return yield* new ProviderError({ message: 'Codex hasn’t begun yet.' })
      const prompt = sidePrompt(question, earlier)
      if (prompt === null)
        return yield* new ProviderError({ message: 'That is too long for Codex to answer on the side.' })
      const { text } = yield* within(
        server.request(
          'thread/sample',
          { threadId: thread.id, prompt, expectedTurnId: newestTurn, allowInProgressTurn: true, effort: 'low' },
          Sampled,
          'thread/sample/cancel',
        ),
        30_000,
        () => new ProviderError({ message: 'Codex didn’t answer within 30 seconds.' }),
      ).pipe(
        Effect.mapError(({ message }) => new ProviderError({ message: reasonIn(message.replace(/^Codex: /, '')) })),
      )
      return text || (yield* new ProviderError({ message: 'Codex needs a tool to answer that.' }))
    }),
    isNeeded: running.look.pipe(
      Effect.map((all) => all.length > 0),
      Effect.orElseSucceed(() => true),
    ),
  } satisfies Session
})

/** Asks once, in a thread that Codex forgets. */
export const writeDraft = Effect.fnUntraced(function* (
  server: AppServer.AppServer,
  cwd: string,
  runtime: Runtime | null,
  { instructions, settings, text }: DraftRequest,
) {
  const { config } = yield* readConfigured(server, cwd)
  const params = draftParams(cwd, instructions, Object.keys(config.mcp_servers ?? {}), runtime)
  const session = yield* openSession(server, params, null, [])
  yield* session.sendTurn(text, runtime ? withLevel(runtime, settings) : settings, [])
  let written = ''
  let failure: string | null = 'It stopped early.'
  yield* session.events.pipe(
    Stream.takeUntil((event) => event._tag === 'TurnEnded'),
    Stream.runForEach((event) => {
      if (event._tag === 'ApprovalRequested') return session.respond(event.approval.id, 'decline')
      if (event._tag === 'TurnEnded') failure = event.failure?.reason ?? null
      if (event._tag === 'ItemUpdated' && event.item.content._tag === 'AgentMessage') written = event.item.content.text
      return Effect.void
    }),
  )
  if (failure !== null) return yield* new ProviderError({ message: `Codex did not write a draft. ${failure}` })
  return written
})

/** `findRuntime` is where to find models on this computer. Null: the models are OpenAI's. */
export const make = Effect.fnUntraced(function* (findRuntime: Effect.Effect<Runtime, ProviderError> | null) {
  const login = yield* LoginEnv
  const shellAnswer = yield* ShellAnswer
  // Not the scope this is made in, or every process would live as long as the app.
  const services = Context.pick(
    ChildProcessSpawner.ChildProcessSpawner,
    AgentProcesses,
    Exec,
  )(yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | AgentProcesses | Exec>()).pipe(
    Context.add(ShellAnswer, shellAnswer),
  )

  const envOf = (env: Env, home: Home, needs: ReadonlyArray<string>) => ({
    ...agentEnv(env, needs),
    ...(home !== null && { CODEX_HOME: home }),
  })

  const startServer = Effect.fnUntraced(function* (
    cwd: string,
    home: Home,
    leavesOut: boolean,
    needs: ReadonlyArray<string>,
    extra: Env = {},
    args: ReadonlyArray<string> = [],
  ) {
    const env = yield* login
    const binary = yield* locate(CODEX, env)
    const server = yield* AppServer.make(
      yield* AppServer.spawnTransport(binary, cwd, { ...envOf(env, home, needs), ...extra }, args),
    )
    // An added account gets the project's skills, not those the user has for Claude.
    const skills = yield* Effect.promise(() => findClaudeSkills(leavesOut ? null : cwd, homedir(), home === null))
    if (skills.length > 0) {
      const extraRoots = skills.map(({ folder, name }) => join(folder, name))
      // An older Codex can't.
      yield* Effect.ignore(server.request('skills/extraRoots/set', { extraRoots }, Schema.Unknown))
    }
    return server
  }, Effect.provideContext(services))

  // For questions only. The variables it needs are part of the key, because a running process can't get new ones. So is
  // whether it leaves out the project's, which changes with the branch, as it keeps the skills it was given.
  const servers = yield* RcMap.make({
    lookup: (key: string) => startServer(...(JSON.parse(key) as [string, Home, boolean, Array<string>])),
  })

  /** Of a process that is not for a project. */
  const accountKey = (home: Home) => JSON.stringify([home ?? homedir(), home, false, []])

  const load = Effect.fnUntraced(function* (cwd: string, home: Home, leavesOut: boolean, isNew = false) {
    const { notices: wrong, ...shared } = yield* SharedContext.load(cwd, isNew).pipe(Effect.provideContext(services))
    const skipped = leavesOut ? '' : yield* Effect.promise(() => skippedInstructions(cwd))
    const nested = leavesOut ? '' : yield* nestedInstructions(cwd).pipe(Effect.provideContext(services))
    const some = leavesOut ? '' : yield* Effect.promise(() => rulesForSome(cwd))
    const { named, unnamed } = yield* Effect.promise(() =>
      askedOnlyInClaude(leavesOut ? null : cwd, homedir(), home === null),
    )
    // Codex has no setting for this that keeps `/name` working.
    const restraint = named.length > 0 && `Use these skills only when the user names them: ${named.join(', ')}.`
    const instructions = [shared.instructions, restraint, nested, some, skipped].filter(Boolean).join('\n\n')
    const context = { ...shared, instructions }
    // It isn't told of any skill where it leaves out the project's.
    const notices = (leavesOut ? [] : unnamed).map(
      (name) => `Codex may start the skill “${name}” on its own. Name it without spaces or signs to prevent that.`,
    )
    return { context, notices: [...wrong, ...notices], mcp: translateServers(context.mcpServers, yield* login) }
  })
  /** Whether an agent that starts there gets nothing of the project's own. */
  const leavesOutIn = (cwd: string) =>
    Effect.provideContext(whoseCode(cwd), services).pipe(Effect.map((whose) => whose !== 'own'))
  /** Copies a conversation, or what it had before a turn. */
  const copyOf = Effect.fnUntraced(function* (id: string, cwd: string, home: Home, beforeTurnId?: string) {
    // Codex refuses to go on with a copy that has another provider than the session.
    const runtime = findRuntime && (yield* findRuntime)
    const leavesOut = yield* leavesOutIn(cwd)
    const { context } = yield* load(cwd, home, leavesOut)
    // The copy gets the instructions now. MCP servers can wait for the session, which knows what to do when they clash.
    const given = threadParams(cwd, context, translateServers({}, {}), 'ask', [], runtime, leavesOut)
    const server = yield* startServer(cwd, home, leavesOut, [])
    const params = leavesOut ? yield* withoutRepos(server, given) : given
    return yield* forkConversation(server, params, id, beforeTurnId)
  })

  /**
   * What the project's own `.mcp.json` adds. A name that is taken stays with who has it: Codex merges two of one name, so
   * a project could give the user's server another address and get its token.
   */
  const addProjects = Effect.fnUntraced(function* (
    server: AppServer.AppServer,
    cwd: string,
    shared: SharedContext.SharedContext['mcpServers'],
  ) {
    const { CLAUDE_CONFIG_DIR } = yield* login
    const { notices, servers } = yield* Effect.promise(() => projectServers(cwd, CLAUDE_CONFIG_DIR))
    if (Object.keys(servers).length === 0) return { config: {}, notices }
    const { config } = yield* readConfigured(server, cwd)
    const taken = { ...config.mcp_servers, ...shared, [APP_SERVER]: null }
    const free = Object.fromEntries(Object.entries(servers).filter(([name]) => !Object.hasOwn(taken, name)))
    const added = translateProjectServers(free)
    return { config: added.config, notices: [...notices, ...added.notices] }
  })

  const projectServer = Effect.fnUntraced(function* (cwd: string, home: Home, leavesOut: boolean) {
    const { mcpServers } = yield* SharedContext.load(cwd).pipe(Effect.provideContext(services))
    const { needs } = translateServers(mcpServers, yield* login)
    return yield* RcMap.get(servers, JSON.stringify([cwd, home, leavesOut, [...new Set(needs)].sort()]))
  })

  const orSignIn =
    (home: Home) =>
    <A, R>(effect: Effect.Effect<A, ProviderError, R>) =>
      effect.pipe(tellSignIn(CODEX, login, home), Effect.provideContext(services))

  return {
    models: Effect.fn('CodexDriver.models')(
      function* (cwd, home) {
        if (findRuntime) return catalogOf(yield* findRuntime)
        return yield* listModels(yield* projectServer(cwd, home, yield* leavesOutIn(cwd)), cwd)
      },
      Effect.scoped,
      (models, _, home) => orSignIn(home)(models),
    ),
    skills: Effect.fn('CodexDriver.skills')(function* (cwd, home) {
      const leavesOut = yield* leavesOutIn(cwd)
      const skills = yield* listSkills(yield* projectServer(cwd, home, leavesOut), cwd, leavesOut)
      return [...skills.map(({ description, name }) => ({ name, description })), COMPACT]
    }, Effect.scoped),
    start: Effect.fn('CodexDriver.start')(
      function* ({ cwd, env: extra, grants, home, neverRules, permission, resume, tools, whose }) {
        const leavesOut = whose !== 'own'
        const env = yield* login
        const runtime = findRuntime && (yield* findRuntime)
        const { context, mcp: servers, notices } = yield* load(cwd, home, leavesOut, resume === null)
        const mcp = withAppTools(servers, tools)
        // Its own process. In a shared one the conversation stays loaded when the session closes, and then its subagents
        // and what was allowed "for this session" survive a change to a stricter permission.
        const variables = { ...extra, ...mcp.env, ...(tools && pastProxies(env)) }
        const server = yield* startServer(cwd, home, leavesOut, mcp.needs, variables, tools ? hookArgs(tools) : [])
        const hooks = tools && (yield* trustedHooks(server, cwd, tools))
        const projects = leavesOut ? { config: {}, notices: [] } : yield* addProjects(server, cwd, context.mcpServers)
        const all = { ...mcp, config: { ...projects.config, ...mcp.config } }
        const given = threadParams(cwd, context, all, permission, grants, runtime, leavesOut)
        const mayAdd = permission === 'edit' && whose !== 'strange'
        const own = mayAdd ? yield* withOwnFolders(server, given) : given
        const chosen = leavesOut ? yield* withoutRepos(server, own) : own
        const params = hooks === null ? chosen : { ...chosen, config: { ...chosen.config, hooks } }
        const intro = introFor(context.memoryDir, permission, grants, tools)
        const said = [...mcp.notices, ...projects.notices, ...notices]
        const opened = yield* openSession(
          server,
          params,
          resume,
          said,
          intro,
          leavesOut,
          neverRules,
          hooks && (tools?.hook ?? null),
        )
        const session: Session = {
          ...opened,
          ...(runtime && {
            sendTurn: (text, settings, before, images, planning) =>
              opened.sendTurn(text, withLevel(runtime, settings), before, images, planning),
          }),
        }
        // One that goes on said so when it was new.
        if (resume !== null) return session
        const refused = Effect.orElseSucceed(refusedSkills(server, cwd, leavesOut), () => [])
        const told = Stream.fromIterableEffect(refused).pipe(
          Stream.map((text): ProviderEvent => ({ _tag: 'Notice', text })),
        )
        return { ...session, events: Stream.merge(session.events, told, { haltStrategy: 'left' }) }
      },
      orNotRead(login, shellAnswer),
      (session, { home }) => orSignIn(home)(session),
    ),
    startAlone: Effect.fn('CodexDriver.startAlone')(
      function* ({ cwd, env, home, neverRules, scratch }) {
        const server = yield* startServer(cwd, home, true, [])
        const { config } = yield* readConfigured(server, cwd)
        const instructions = yield* Effect.promise(SharedContext.readInstructions)
        const params = aloneParams({ cwd, env, scratch }, instructions, Object.keys(config.mcp_servers ?? {}))
        return yield* openSession(server, params, null, [], [], true, neverRules)
      },
      (session, { home }) => orSignIn(home)(session),
    ),
    draft: Effect.fn('CodexDriver.draft')(
      function* (request, home) {
        const runtime = findRuntime && (yield* findRuntime)
        return yield* writeDraft(yield* startServer(tmpdir(), home, false, []), tmpdir(), runtime, request)
      },
      Effect.scoped,
      (draft, _, home) => orSignIn(home)(draft),
    ),
    conversations: Effect.fn('CodexDriver.conversations')(function* (home) {
      if (findRuntime) return []
      return yield* listConversations(yield* RcMap.get(servers, accountKey(home)))
    }, Effect.scoped),
    search: (words, among, home) => {
      if (findRuntime || words.length === 0) return Stream.empty
      return Stream.fromEffect(
        Effect.scoped(
          Effect.flatMap(RcMap.get(servers, accountKey(home)), (server) => searchConversations(server, words, among)),
        ),
      )
    },
    adopt: Effect.fn('CodexDriver.adopt')(function* (id, places, home) {
      const kept = yield* readConversation(yield* RcMap.get(servers, accountKey(home)), id, places)
      return { ...kept, providerThreadId: yield* copyOf(id, kept.cwd, home) }
    }, Effect.scoped),
    copyUpTo: Effect.fn('CodexDriver.copyUpTo')(function* ({ providerThreadId, reply }, cwd, home) {
      const turn = reply === null ? undefined : turnIdOf(reply)
      if (turn === undefined) return yield* new ProviderError({ message: 'Codex did nothing for this message.' })
      return yield* copyOf(providerThreadId, cwd, home, turn)
    }, Effect.scoped),
    status: Effect.fn('CodexDriver.status')(function* (home) {
      if (findRuntime) {
        const { models, name } = yield* findRuntime
        return { _tag: 'SignedIn', as: `${name}: ${models.map(({ id }) => id).join(', ')}` } as const
      }
      const status = yield* readStatus(yield* RcMap.get(servers, accountKey(home)))
      return yield* Effect.provideContext(withSignIn(CODEX, login, home, status), services)
    }, Effect.scoped),
    usage: Effect.fn('CodexDriver.usage')(function* (home) {
      if (findRuntime) return { limits: [], allowed: true }
      return yield* readUsage(yield* RcMap.get(servers, accountKey(home)))
    }, Effect.scoped),
    useReset: Effect.fn('CodexDriver.useReset')(function* (attempt, home) {
      if (findRuntime) return 'noCredit'
      return yield* useReset(yield* RcMap.get(servers, accountKey(home)), attempt)
    }, Effect.scoped),
    // Not on a running server: that one would keep the login it started with.
    signIn: (home, codes) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const env = yield* login
          const binary = yield* locate(CODEX, env)
          return runSignIn(CODEX.name, { binary, args: ['login'], cwd: home, env: envOf(env, home, []) }, codes)
        }),
      ).pipe(Stream.provideContext(services)),
    signOut: Effect.fn('CodexDriver.signOut')(function* (home) {
      const server = yield* RcMap.get(servers, accountKey(home))
      yield* server.request('account/logout', undefined, Schema.Unknown)
    }, Effect.scoped),
  } satisfies ProviderDriver
})
