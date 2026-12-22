import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Duration, Effect, Exit, Layer, Queue, Scope, Stream } from 'effect'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent } from '../src/backend/Driver.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { type Item, ItemId, type ThreadEvent, type ThreadId, type ThreadState } from '../src/shared/domain.ts'
import * as Transcript from '../src/shared/transcript.ts'

/** A driver the test controls step by step. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'threads-'))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const calls: Array<string> = []
  /** What the provider calls the conversation, and how long it takes to close. */
  const conversation = { id: 'provider-1', closing: null as Duration.Duration | null }
  const ready = yield* Deferred.make<void, ProviderError>()
  let events = yield* Queue.make<ProviderEvent, ProviderError>()
  const driver = (name: string): ProviderDriver => ({
    start: ({ resume }) =>
      Effect.gen(function* () {
        calls.push(`${name}start ${resume}`)
        yield* Effect.addFinalizer(() => {
          const close = Effect.sync(() => calls.push('closed'))
          return conversation.closing ? Effect.delay(close, conversation.closing) : close
        })
        yield* Deferred.await(ready)
        events = yield* Queue.make<ProviderEvent, ProviderError>()
        return {
          get providerThreadId() {
            return conversation.id
          },
          events: Stream.fromQueue(events),
          sendTurn: (text) => Effect.sync(() => void calls.push(`turn ${text}`)),
          interrupt: Effect.sync(() => void calls.push('interrupt')),
          respond: (id, decision) => Effect.sync(() => void calls.push(`respond ${id} ${decision}`)),
        }
      }),
  })
  /** Starts the service on the same database, as a new launch of the app would. */
  const launch = Effect.gen(function* () {
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        Threads.layer.pipe(
          Layer.provide(Layer.succeed(Drivers, { codex: driver(''), claude: driver('claude ') })),
          Layer.provide(Store.layer(join(dir, 'data.db'))),
        ),
      ),
      scope,
    )
    return { threads: Context.get(context, Threads), quit: Scope.close(scope, Exit.void) }
  })
  return {
    dir,
    calls,
    conversation,
    ready,
    launch,
    emit: (event: ProviderEvent) => Queue.offer(events, event),
    crash: () => Queue.fail(events, new ProviderError({ message: 'gone' })),
  }
})

type Service = Threads['Service']
const stateIs = (threads: Service, id: ThreadId, tag: ThreadState['_tag']) =>
  threads.workspace.pipe(
    Stream.takeUntil((w) => w.threads.find((t) => t.id === id)?.state._tag === tag),
    Stream.runDrain,
    Effect.timeout('5 seconds'),
  )
const snapshot = (threads: Service, id: ThreadId) =>
  threads.watch(id).pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map((events) => events.reduce(Transcript.apply, Transcript.empty)),
  )
const newThread = Effect.fnUntraced(function* (threads: Service, dir: string) {
  const project = yield* threads.addProject(dir)
  return (yield* threads.createThread(project.id, 'codex')).id
})
const reply = (status: Item['status'], text: string): Item => ({
  id: ItemId.make('r'),
  status,
  content: { _tag: 'AgentMessage', text },
})

describe('Threads', () => {
  it.live('rejects bad input with a message', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      assert.include((yield* Effect.flip(threads.addProject(join(dir, 'nope')))).message, 'is not a folder')
      const id = yield* newThread(threads, dir)
      assert.strictEqual((yield* threads.addProject(dir)).path, (yield* threads.addProject(`${dir}/.`)).path)
      assert.include((yield* Effect.flip(threads.sendTurn(id, '  '))).message, 'Write a message')
    }),
  )

  it.live('starts one turn when Send is pressed twice', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const results = yield* Effect.all([threads.sendTurn(id, 'a'), threads.sendTurn(id, 'a')].map(Effect.exit), {
        concurrency: 2,
      })
      assert.strictEqual(results.filter(Exit.isSuccess).length, 1)
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(calls, ['start null', 'turn a'])
    }),
  )

  it.live('closes all sessions at once', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      conversation.closing = Duration.millis(300)
      const { quit, threads } = yield* launch
      for (let i = 0; i < 5; i++) {
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
      }
      const [took] = yield* Effect.timed(quit)
      assert.strictEqual(calls.filter((call) => call === 'closed').length, 5)
      assert.isBelow(Duration.toMillis(took), 900)
    }),
  )

  it.live('stops a turn that is still starting', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* threads.interrupt(id)
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(calls, ['start null'])
    }),
  )

  it.live('reports a failed start once and can try again', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.fail(ready, new ProviderError({ message: 'Codex was not found.' }))
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Failed')
      const { items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(
        items.map((item) => item.content),
        [
          { _tag: 'UserMessage', text: 'a' },
          { _tag: 'Notice', text: 'Codex was not found.' },
        ],
      )
      yield* threads.sendTurn(id, 'b')
      assert.include(calls, 'closed')
    }),
  )

  it.live('answers an approval once and clears it when the turn ends', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const approval = { title: 't', detail: 'd', reason: null, options: ['accept'] as const }
      const [one, two] = ['1', '2'].map((n) => ({ ...approval, id: n as never }))
      if (!one || !two) return
      yield* emit({ _tag: 'ApprovalRequested', approval: one })
      yield* emit({ _tag: 'ApprovalRequested', approval: two })
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* Effect.sleep('20 millis')
      yield* threads.respond(id, one.id, 'accept')
      yield* Effect.flip(threads.respond(id, one.id, 'accept'))
      assert.strictEqual(calls.filter((call) => call.startsWith('respond')).length, 1)
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual((yield* snapshot(threads, id)).approvals, [])
    }),
  )

  it.live('resumes after a crash with a fresh session', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'half') })
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      assert.include(
        (yield* snapshot(threads, id)).items.map((item) => item.status),
        'interrupted',
      )
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(
        calls.filter((call) => call !== 'closed'),
        ['start null', 'turn a', 'start provider-1', 'turn b'],
      )
      assert.include(calls, 'closed')
    }),
  )

  it.live('starts over when the provider never began the first turn', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* first.threads.interrupt(id)
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit

      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(
        calls.filter((call) => call !== 'closed'),
        ['start null', 'start null', 'turn b'],
      )
    }),
  )

  it.live('keeps the agent of a thread, and treats threads from before there was a choice as Codex', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const old = new DatabaseSync(join(dir, 'data.db'))
      const first = yield* launch
      const project = yield* first.threads.addProject(dir)
      const { id } = yield* first.threads.createThread(project.id, 'claude')
      const legacy = yield* newThread(first.threads, dir)
      yield* first.quit
      old.exec('ALTER TABLE threads DROP COLUMN provider; DELETE FROM effect_sql_migrations WHERE migration_id = 2')
      const upgraded = yield* launch
      yield* upgraded.quit
      old.prepare("UPDATE threads SET provider = 'claude' WHERE id = ?").run(id)
      old.close()

      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* threads.sendTurn(legacy, 'b')
      yield* stateIs(threads, legacy, 'Running')
      assert.deepStrictEqual(calls, ['claude start null', 'turn a', 'start null', 'turn b'])
    }),
  )

  it.live('resumes the conversation a turn ended with', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, '/clear')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(first.threads, id, 'Running')
      conversation.id = 'provider-2'
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit
      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'more')
      yield* stateIs(threads, id, 'Running')
      assert.include(calls, 'start provider-2')
    }),
  )

  it.live('keeps half-streamed text when the app quits mid-turn', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a title\nand more')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', '') })
      yield* emit({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'half a sen' })
      yield* Effect.sleep('20 millis')
      yield* first.quit
      assert.include(calls, 'closed')

      const { threads } = yield* launch
      const [workspace] = yield* threads.workspace.pipe(Stream.take(1), Stream.runCollect)
      assert.deepStrictEqual(
        workspace?.threads.map(({ title, state }) => [title, state._tag]),
        [['a title', 'Idle']],
      )
      assert.deepStrictEqual((yield* snapshot(threads, id)).items.at(-1), reply('interrupted', 'half a sen'))
    }),
  )

  it.live('gives a late subscriber every event exactly once', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', '') })
      const numbers = Array.from({ length: 300 }, (_, i) => `${i},`)
      const send = Effect.forEach(numbers, (text) =>
        Effect.andThen(emit({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text }), Effect.yieldNow),
      )
      const watch = threads.watch(id).pipe(
        Stream.scan(
          () => Transcript.empty,
          (state, event: ThreadEvent) => Transcript.apply(state, event),
        ),
        Stream.map((state) => state.items.at(-1)?.content),
        Stream.takeUntil((content) => content?._tag === 'AgentMessage' && content.text.endsWith('299,')),
        Stream.runLast,
        Effect.timeout('5 seconds'),
      )
      const [, ...finals] = yield* Effect.all(
        [send, watch, Effect.andThen(Effect.sleep('1 millis'), watch), Effect.andThen(Effect.sleep('3 millis'), watch)],
        { concurrency: 'unbounded' },
      )
      for (const final of finals)
        assert.deepStrictEqual(
          final.pipe((o) => (o._tag === 'Some' ? o.value : null)),
          { _tag: 'AgentMessage', text: numbers.join('') },
        )
    }),
  )
})
