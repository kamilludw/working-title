import { Deferred, Effect, Exit, Queue, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { AgentProcesses } from '../AgentProcesses.ts'
import { ProviderError } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'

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

export type Incoming =
  | { readonly _tag: 'Notification'; readonly method: string; readonly params: unknown }
  | { readonly _tag: 'Request'; readonly id: RequestId; readonly method: string; readonly params: unknown }

export type Reply =
  { readonly result: unknown } | { readonly error: { readonly code: number; readonly message: string } }

/** Newline-delimited JSON in both directions. `lines` fails when the other side goes away. */
export interface Transport {
  readonly send: (line: string) => Effect.Effect<void>
  readonly lines: Stream.Stream<string, ProviderError>
}

export interface AppServer {
  readonly request: <A>(method: string, params: unknown, result: Schema.Decoder<A>) => Effect.Effect<A, ProviderError>
  readonly reply: (id: RequestId, reply: Reply) => Effect.Effect<void>
  /** Everything Codex sends about one thread, from this call on, until the scope closes. */
  readonly subscribe: (threadId: string) => Effect.Effect<Stream.Stream<Incoming, ProviderError>, never, Scope.Scope>
}

const unsupported: Reply = { error: { code: -32601, message: 'Not supported by this client' } }

export const make = Effect.fnUntraced(function* (transport: Transport) {
  const pending = new Map<RequestId, Deferred.Deferred<unknown, ProviderError>>()
  const subscribers = new Map<string, Queue.Queue<Incoming, ProviderError>>()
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
    const queue = isThreadScoped(params) ? subscribers.get(params.threadId) : undefined
    if (queue) {
      yield* Queue.offer(
        queue,
        id === undefined ? { _tag: 'Notification', method, params } : { _tag: 'Request', id, method, params },
      )
    } else if (id !== undefined) {
      // Codex waits for every answer, so nothing may go unanswered.
      yield* reply(id, unsupported)
    }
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

  const server: AppServer = {
    reply,
    request: (method, params, result) =>
      Effect.gen(function* () {
        if (gone) return yield* gone
        const id = nextId++
        const waiting = yield* Deferred.make<unknown, ProviderError>()
        pending.set(id, waiting)
        yield* send({ id, method, params })
        const answer = yield* Deferred.await(waiting).pipe(
          Effect.timeoutOrElse({
            duration: '60 seconds',
            orElse: () => new ProviderError({ message: `Codex did not answer ${method}.` }),
          }),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        )
        return yield* Schema.decodeUnknownEffect(result)(answer).pipe(
          Effect.mapError(() => new ProviderError({ message: `Codex gave an unexpected answer to ${method}.` })),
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

  yield* server.request(
    'initialize',
    { clientInfo: { name: 'working-title', title: null, version: '0.0.0' }, capabilities: null },
    Schema.Unknown,
  )
  yield* send({ method: 'initialized' })
  return server
})

/** Runs `codex app-server`. Closing the scope kills it and every process it started. */
export const spawnTransport = Effect.fnUntraced(function* (binary: string, cwd: string, env: Env) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const processes = yield* AgentProcesses
  const failed = (error: { readonly message: string }) => new ProviderError({ message: `Codex: ${error.message}` })

  const child = yield* spawner
    .spawn(ChildProcess.make(binary, ['app-server'], { cwd, env, killSignal: 'SIGTERM', forceKillAfter: '3 seconds' }))
    .pipe(Effect.mapError(failed))
  yield* processes.track(child.pid)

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
    lines: child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapError(failed),
      Stream.concat(Stream.fromEffectDrain(ended)),
    ),
  } satisfies Transport
})
