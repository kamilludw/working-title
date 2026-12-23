import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Duration, Effect, Exit, Layer, Option, Queue, Scope, Stream } from 'effect'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent } from '../src/backend/Driver.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import {
  type Item,
  ItemId,
  type Settings,
  type ThreadEvent,
  type ThreadId,
  type ThreadState,
  UNSET,
} from '../src/shared/domain.ts'
import * as Transcript from '../src/shared/transcript.ts'

/** A driver the test controls step by step. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'threads-'))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const calls: Array<string> = []
  const sentWith: Array<Settings> = []
  /** What the provider calls the conversation, and how long it takes to close. */
  const conversation = { id: 'provider-1', closing: null as Duration.Duration | null }
  const ready = yield* Deferred.make<void, ProviderError>()
  let events = yield* Queue.make<ProviderEvent, ProviderError>()
  /** Whether listing models works. */
  const listing = { fails: false }
  const driver = (name: string): ProviderDriver => ({
    models: (cwd) =>
      Effect.suspend(() => {
        calls.push(`${name}models ${cwd === realpathSync(dir)}`)
        return listing.fails
          ? new ProviderError({ message: 'not signed in' })
          : Effect.succeed({ models: [], defaults: UNSET })
      }),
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
          sendTurn: (text, settings, history) =>
            Effect.sync(() => {
              calls.push(`turn ${history === null ? '' : `${history} `}${text}`)
              sentWith.push(settings)
            }),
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
    sentWith,
    listing,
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
  const { id } = yield* threads.createThread(project.id)
  yield* threads.configureThread(id, 'codex', UNSET)
  return id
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
      const { id, provider } = yield* first.threads.createThread(project.id)
      assert.strictEqual(provider, 'claude')
      const legacy = yield* newThread(first.threads, dir)
      yield* first.quit
      for (const column of ['provider', 'settings', 'providerThreadOf'])
        old.exec(`ALTER TABLE threads DROP COLUMN ${column}`)
      old.exec("DELETE FROM effect_sql_migrations WHERE migration_id > 1; UPDATE threads SET providerThreadId = 'old'")
      const upgraded = yield* launch
      yield* upgraded.quit
      old.prepare("UPDATE threads SET provider = 'claude', providerThreadOf = 'claude' WHERE id = ?").run(id)
      old.close()

      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* threads.sendTurn(legacy, 'b')
      yield* stateIs(threads, legacy, 'Running')
      assert.deepStrictEqual(calls, ['claude start old', 'turn a', 'start old', 'turn b'])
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

  const threadOf = (threads: Service, id: ThreadId) =>
    threads.workspace.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map(([workspace]) => workspace?.threads.find((thread) => thread.id === id)),
    )
  /** Runs a whole turn that the agent answers. */
  const chat = Effect.fnUntraced(function* (
    { emit }: { readonly emit: (event: ProviderEvent) => Effect.Effect<unknown> },
    threads: Service,
    id: ThreadId,
    text: string,
  ) {
    yield* threads.sendTurn(id, text)
    yield* stateIs(threads, id, 'Running')
    yield* emit({ _tag: 'TurnStarted' })
    yield* emit({ _tag: 'ItemUpdated', item: { ...reply('completed', `re: ${text}`), id: ItemId.make(text) } })
    yield* emit({ _tag: 'TurnEnded', failure: null })
    yield* stateIs(threads, id, 'Idle')
  })
  const FAST: Settings = { model: 'm', effort: 'max', speed: 'fast', ultracode: true }

  it.live('sends each turn with the settings of its thread, also after a restart', () =>
    Effect.gen(function* () {
      const { dir, launch, ready, sentWith, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      yield* first.threads.configureThread(id, 'codex', FAST)
      yield* chat(rest, first.threads, id, 'b')
      yield* first.quit
      const { threads } = yield* launch
      assert.deepStrictEqual((yield* threadOf(threads, id))?.settings, FAST)
      yield* chat(rest, threads, id, 'c')
      assert.deepStrictEqual(sentWith, [UNSET, FAST, FAST])
      assert.deepStrictEqual(
        rest.calls.filter((call) => call.startsWith('start')),
        ['start null', 'start provider-1'],
      )
    }),
  )

  it.live('starts a thread like the newest one, without what costs extra', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, 'codex', FAST)
      const project = yield* threads.addProject(dir)
      const { provider, settings } = yield* threads.createThread(project.id)
      assert.strictEqual(provider, 'codex')
      assert.deepStrictEqual(settings, { model: 'm', effort: 'max', speed: null, ultracode: null })
    }),
  )

  it.live('hands the messages to another agent once, and goes back for free before that', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* chat(rest, threads, id, 'a')
      yield* threads.configureThread(id, 'claude', UNSET)
      yield* threads.configureThread(id, 'codex', UNSET)
      yield* chat(rest, threads, id, 'b')
      yield* threads.configureThread(id, 'claude', UNSET)
      conversation.id = 'claude-1'
      yield* chat(rest, threads, id, 'c')
      yield* chat(rest, threads, id, 'd')

      const [, second = '', handedOver = '', last] = calls.filter((call) => call.startsWith('turn'))
      assert.strictEqual(second, 'turn b')
      assert.match(handedOver, /^turn <earlier_conversation>.*User: a\n\nAgent: re: a.*User: b.*c$/s)
      assert.strictEqual(handedOver.match(/\bc\b/g)?.length, 1)
      assert.strictEqual(last, 'turn d')
      assert.deepStrictEqual(
        calls.filter((call) => call.includes('start')),
        ['start null', 'start provider-1', 'claude start null'],
      )
      const { items } = yield* snapshot(threads, id)
      assert.lengthOf(
        items.filter(({ content }) => content._tag === 'Notice'),
        1,
      )
      assert.strictEqual(calls.filter((call) => call === 'closed').length, 2)
    }),
  )

  it.live('does not change settings in the middle of a turn', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      assert.include((yield* Effect.flip(threads.configureThread(id, 'claude', UNSET))).message, 'still working')
      assert.strictEqual((yield* threadOf(threads, id))?.provider, 'codex')
    }),
  )

  it.live('deletes a thread and stops its agent, whatever it is doing', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const first = yield* launch
      const starting = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(starting, 'a')
      yield* first.threads.deleteThread(starting)
      yield* Deferred.succeed(ready, undefined)
      const running = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(running, 'b')
      yield* stateIs(first.threads, running, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'half') })
      yield* first.threads.deleteThread(running)
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'late') })
      const kept = yield* newThread(first.threads, dir)
      assert.include((yield* Effect.flip(first.threads.sendTurn(running, 'c'))).message, 'no longer exists')
      assert.deepStrictEqual(
        calls.filter((call) => call !== 'start null'),
        ['closed', 'turn b', 'closed'],
      )
      yield* first.quit

      const { threads } = yield* launch
      assert.isDefined(yield* threadOf(threads, kept))
      assert.isUndefined(yield* threadOf(threads, starting))
      assert.isUndefined(yield* threadOf(threads, running))
      const db = new DatabaseSync(join(dir, 'data.db'))
      assert.deepStrictEqual(db.prepare('SELECT * FROM items').all(), [])
      db.close()
    }),
  )

  it.live('deletes a project with its threads, but not its folder', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, emit, launch, ready } = yield* setup
      const { quit, threads } = yield* launch
      const other = join(dir, 'other')
      mkdirSync(other)
      const kept = yield* newThread(threads, other)
      const idle = yield* newThread(threads, dir)
      const running = yield* newThread(threads, dir)
      const { id } = yield* threads.addProject(dir)
      yield* Deferred.succeed(ready, undefined)
      yield* threads.sendTurn(running, 'a')
      yield* stateIs(threads, running, 'Running')

      conversation.closing = Duration.millis(300)
      yield* threads.deleteProject(id)
      // Without waiting for the agent to stop.
      const again = yield* threads.addProject(dir)
      assert.notStrictEqual(again.id, id)
      assert.notInclude(calls, 'closed')
      for (const effect of [threads.createThread(id), threads.deleteProject(id)])
        assert.include((yield* Effect.flip(effect)).message, 'no longer exists')
      for (const thread of [idle, running]) assert.isUndefined(yield* threadOf(threads, thread))
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'late') })
      yield* quit

      assert.include(calls, 'closed')
      assert.isTrue(existsSync(dir))
      const next = yield* launch
      assert.isDefined(yield* threadOf(next.threads, kept))
      assert.isUndefined(yield* threadOf(next.threads, idle))
      assert.isUndefined(yield* threadOf(next.threads, running))
      assert.strictEqual((yield* next.threads.addProject(dir)).id, again.id)
    }),
  )

  it.live('lists models once per project, but tries again after a failure', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, listing } = yield* setup
      const { threads } = yield* launch
      const { id } = yield* threads.addProject(dir)
      listing.fails = true
      assert.include((yield* Effect.flip(threads.listModels(id, 'codex'))).message, 'not signed in')
      listing.fails = false
      yield* threads.listModels(id, 'codex')
      yield* threads.listModels(id, 'codex')
      assert.deepStrictEqual(calls, ['models true', 'models true'])
    }),
  )

  it.live('renames projects and threads for good', () =>
    Effect.gen(function* () {
      const { dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const project = yield* first.threads.addProject(dir)
      yield* first.threads.renameThread(id, '  My chat ')
      yield* first.threads.renameProject(project.id, ' My project ')
      for (const blank of [first.threads.renameThread(id, ' '), first.threads.renameProject(project.id, '')])
        assert.strictEqual((yield* Effect.flip(blank)).message, 'A name can’t be empty.')
      // A name the user gave is not replaced by the first message.
      yield* first.threads.sendTurn(id, 'hello')
      yield* first.quit

      const { threads, quit } = yield* launch
      const workspace = yield* Stream.runHead(threads.workspace).pipe(Effect.map(Option.getOrThrow))
      assert.deepStrictEqual(
        [workspace.threads.map(({ title }) => title), workspace.projects.map(({ name }) => name)],
        [['My chat'], ['My project']],
      )
      // The same folder as before, under its new name.
      assert.deepStrictEqual(yield* threads.addProject(dir), { ...project, name: 'My project' })
      assert.isTrue(existsSync(project.path))
      yield* threads.deleteProject(project.id)
      yield* Effect.flip(threads.renameThread(id, 'back'))
      yield* Effect.flip(threads.renameProject(project.id, 'back'))
      yield* quit
    }).pipe(Effect.scoped),
  )
})
