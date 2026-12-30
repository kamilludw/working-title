import { Deferred, Effect, Exit, Queue, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { AgentProcesses } from '../AgentProcesses.ts'
import { within } from '../awakeTime.ts'
import { ProviderError } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'
import { parseVersion } from '../locate.ts'

const RequestId = Schema.Union([Schema.Number, Schema.String])
type RequestId = typeof RequestId.Type

/** One JSON-RPC message from Codex. Which fields are present decides what it is. */
const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(RequestId),
    method: Schema.optionalKey(Schema.String),
    params: Schema.optionalKey(Schema.Unknown),
    result: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
  }),
)
const ThreadScoped = Schema.Struct({ threadId: Schema.String })
const isThreadScoped = Schema.is(ThreadScoped)

/** Not in the chat: Codex repeats some in every turn, and they are seldom about what the user asked. */
const WARNINGS = new Set(['warning', 'configWarning', 'deprecationNotice'])
const Warning = Schema.Union([Schema.Struct({ summary: Schema.String }), Schema.Struct({ message: Schema.String })])
const isWarning = Schema.is(Warning)

export type Incoming =
  | { readonly _tag: 'Notification'; readonly method: string; readonly params: unknown; readonly subagent: boolean }
  | {
      readonly _tag: 'Request'
      readonly id: RequestId
      readonly method: string
      readonly params: unknown
      readonly subagent: boolean
    }

export type Reply =
  { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string } }

/** Newline-delimited JSON in both directions. `lines` fails when the other side goes away. */
export interface Transport {
  readonly send: (line: string) => Effect.Effect<void>
  readonly lines: Stream.Stream<string, ProviderError>
  /** Ends a Codex that no longer answers; `lines` then fails. */
  readonly kill: Effect.Effect<void>
}

export interface AppServer extends Pick<Transport, 'kill'> {
  readonly version: string | null
  /** `cancel` is the method that calls it off, for when nobody waits for the answer any more. */
  readonly request: <A>(
    method: string,
    params: unknown,
    result: Schema.Decoder<A>,
    cancel?: string,
  ) => Effect.Effect<A, ProviderError>
  readonly reply: (id: RequestId, reply: Reply) => Effect.Effect<void>
  /** Everything Codex sends about one thread and its subagents, from this call on, until the scope closes. */
  readonly subscribe: (threadId: string) => Effect.Effect<Stream.Stream<Incoming, ProviderError>, never, Scope.Scope>
}

const ThreadRead = Schema.Struct({
  thread: Schema.Struct({ parentThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
})

/** Subagents run in threads of their own. Of their notifications, only these matter. */
const SUBAGENT_NOTIFICATIONS = new Set([
  'item/started',
  'item/completed',
  'turn/started',
  'turn/completed',
  'serverRequest/resolved',
  'thread/tokenUsage/updated',
])

const unsupported: Reply = { error: { code: -32601, message: 'Not supported by this client' } }

export const make = Effect.fnUntraced(function* (transport: Transport) {
  const pending = new Map<RequestId, Deferred.Deferred<unknown, ProviderError>>()
  const subscribers = new Map<string, Queue.Queue<Incoming, ProviderError>>()
  const strangers = yield* Queue.make<{ readonly threadId: string; readonly message: Incoming }>()
  const parents = new Map<string, string | null>()
  const warnings = new Set<string>()
  let nextId = 0
  let gone: ProviderError | null = null

  const send = (message: object) => transport.send(JSON.stringify(message))
  const reply = (id: RequestId, answer: Reply) => send({ id, ...answer })

  const receive = Effect.fnUntraced(function* (line: string) {
    const message = yield* Schema.decodeUnknownEffect(Message)(line)
    const { id, method, params } = message
    if (method === undefined) {
      const waiting = id === undefined ? undefined : pending.get(id)
      if (!waiting || id === undefined) return
      pending.delete(id)
      yield* message.error
        ? Deferred.fail(waiting, new ProviderError({ message: `Codex: ${message.error.message}` }))
        : Deferred.succeed(waiting, message.result)
      return
    }
    if (WARNINGS.has(method) && isWarning(params)) {
      // A path can name what the user works on.
      const text = ('summary' in params ? params.summary : params.message).replace(/\S*\/.*/s, '…')
      if (!warnings.has(text)) yield* Effect.logWarning(`Codex warns: ${text}`)
      warnings.add(text)
      return
    }
    const threadId = isThreadScoped(params) ? params.threadId : undefined
    const queue = threadId === undefined ? undefined : subscribers.get(threadId)
    const incoming: Incoming =
      id === undefined
        ? { _tag: 'Notification', method, params, subagent: !queue }
        : { _tag: 'Request', id, method, params, subagent: !queue }
    if (queue) yield* Queue.offer(queue, incoming)
    else if (threadId !== undefined && (id !== undefined || SUBAGENT_NOTIFICATIONS.has(method)))
      yield* Queue.offer(strangers, { threadId, message: incoming })
    // Codex waits for every answer, so nothing may go unanswered.
    else if (id !== undefined) yield* reply(id, unsupported)
  })

  yield* transport.lines.pipe(
    Stream.runForEach((line) =>
      Effect.catchTag(receive(line), 'SchemaError', () => Effect.logWarning('ignored a malformed message from Codex')),
    ),
    Effect.andThen(new ProviderError({ message: 'Codex stopped.' })),
    Effect.catchTag('ProviderError', (error) =>
      Effect.gen(function* () {
        gone = error
        for (const waiting of pending.values()) yield* Deferred.fail(waiting, error)
        for (const queue of subscribers.values()) yield* Queue.fail(queue, error)
      }),
    ),
    Effect.forkScoped,
  )

  const server: Omit<AppServer, 'version'> = {
    reply,
    kill: transport.kill,
    request: (method, params, result, cancel) =>
      Effect.gen(function* () {
        if (gone) return yield* gone
        const id = nextId++
        const waiting = yield* Deferred.make<unknown, ProviderError>()
        pending.set(id, waiting)
        yield* send({ id, method, params })
        const answer = yield* within(Deferred.await(waiting), 60_000, () =>
          Effect.andThen(
            Effect.logWarning(`Codex did not answer ${method}`),
            new ProviderError({ message: 'Codex didn’t answer. Try again.' }),
          ),
        ).pipe(
          Effect.onInterrupt(() =>
            cancel === undefined ? Effect.void : send({ id: nextId++, method: cancel, params: { requestId: id } }),
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        return yield* Schema.decodeUnknownEffect(result)(answer).pipe(
          Effect.tapError(() => Effect.logWarning(`Codex gave an unexpected answer to ${method}`)),
          Effect.mapError(
            () =>
              new ProviderError({
                message: 'Codex gave an answer that Hearthside can’t read. Update Codex or Hearthside.',
              }),
          ),
        )
      }),
    subscribe: (threadId) =>
      Effect.gen(function* () {
        const queue = yield* Queue.make<Incoming, ProviderError>()
        yield* Effect.acquireRelease(
          Effect.sync(() => subscribers.set(threadId, queue)),
          () => Effect.sync(() => subscribers.delete(threadId)),
        )
        if (gone) yield* Queue.fail(queue, gone)
        return Stream.fromQueue(queue)
      }),
  }

  /** The subscriber of the nearest ancestor thread that has one. */
  const ownerOf = Effect.fnUntraced(function* (threadId: string) {
    let id: string | null = threadId
    while (id !== null) {
      const queue = subscribers.get(id)
      if (queue) return queue
      let parent: string | null | undefined = parents.get(id)
      if (parent === undefined) {
        const read: typeof ThreadRead.Type = yield* server.request(
          'thread/read',
          { threadId: id, includeTurns: false },
          ThreadRead,
        )
        parent = read.thread.parentThreadId ?? null
        parents.set(id, parent)
      }
      id = parent
    }
    return null
  })
  // One at a time, so messages keep their order, and apart from `receive`, which has to deliver the `thread/read` answer.
  yield* Stream.fromQueue(strangers).pipe(
    Stream.runForEach(({ message, threadId }) =>
      Effect.gen(function* () {
        const queue = yield* ownerOf(threadId).pipe(Effect.orElseSucceed(() => null))
        if (queue) yield* Queue.offer(queue, message)
        else if (message._tag === 'Request') yield* reply(message.id, unsupported)
      }),
    ),
    Effect.forkScoped,
  )

  const about = yield* server.request(
    'initialize',
    { clientInfo: { name: 'hearthside', title: null, version: '0.0.0' }, capabilities: { experimentalApi: true } },
    Schema.Unknown,
  )
  yield* send({ method: 'initialized' })
  // Its `userAgent` starts with our name and then its version.
  return { ...server, version: parseVersion(JSON.stringify(about) ?? '') } satisfies AppServer
})

const KILL = { killSignal: 'SIGTERM', forceKillAfter: '3 seconds' } as const

/**
 * Runs `codex app-server`. Closing the scope stops it, and it then stops the commands it runs. Those have process
 * groups of their own, so they outlive a Codex that crashes or has to be force-killed.
 */
export const spawnTransport = Effect.fnUntraced(function* (
  binary: string,
  cwd: string,
  env: Env,
  args: ReadonlyArray<string> = [],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const record = yield* (yield* AgentProcesses).recorder
  const failed = (error: { readonly message: string }) => new ProviderError({ message: `Codex: ${error.message}` })

  const child = yield* spawner
    .spawn(ChildProcess.make(binary, ['app-server', ...args], { cwd, env, ...KILL }))
    .pipe(Effect.mapError(failed))
  yield* record(child.pid)

  const outgoing = yield* Queue.make<string>()
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.map((line) => `${line}\n`),
    Stream.encodeText,
    Stream.run(child.stdin),
    // A broken pipe means the process ended, which `lines` reports.
    Effect.ignore,
    Effect.forkScoped,
  )

  let lastError = ''
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Effect.sync(() => (lastError = line.trim() || lastError))),
    Effect.ignore,
    Effect.forkScoped,
  )
  const ended = child.exitCode.pipe(
    Effect.exit,
    Effect.flatMap((exit) => {
      const code = Exit.isSuccess(exit) ? ` (exit code ${exit.value})` : ''
      return new ProviderError({ message: `Codex stopped${code}. ${lastError}`.trim() })
    }),
  )

  return {
    send: (line) => Effect.asVoid(Queue.offer(outgoing, line)),
    kill: Effect.ignore(child.kill(KILL)),
    lines: child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapError(failed),
      Stream.concat(Stream.fromEffectDrain(ended)),
    ),
  } satisfies Transport
})
