import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  Cache,
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  PubSub,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import {
  type ApprovalId,
  type Catalog,
  type Decision,
  type Item,
  type ItemContent,
  ItemId,
  type ItemStatus,
  isActive,
  NEW_THREAD,
  PROVIDER_NAMES,
  type Project,
  ProjectId,
  type Provider,
  type Settings,
  type Thread,
  type ThreadEvent,
  ThreadId,
  type ThreadState,
  UNSET,
  type Workspace,
} from '../shared/domain.ts'
import { Rejected } from '../shared/rpc.ts'
import * as Transcript from '../shared/transcript.ts'
import { Drivers, type ProviderDriver, type ProviderEvent, type Session } from './Driver.ts'
import { handOver } from './handOver.ts'
import { Store, type ThreadRow } from './Store.ts'

const gone = new Rejected({ message: 'This thread no longer exists.' })
const nameFrom = (text: string) => {
  const name = text.trim()
  return name === '' ? new Rejected({ message: 'A name can’t be empty.' }) : Effect.succeed(name)
}
const titleFrom = (text: string) => text.trim().split('\n', 1)[0]?.slice(0, 60) || NEW_THREAD

/** Everything known about a thread that has been opened since launch. */
interface Live {
  row: ThreadRow
  /** Everything running for the thread. */
  readonly scope: Scope.Closeable
  transcript: Transcript.Transcript
  /** Numbers events, so a subscriber can skip those its snapshot already contains. */
  seq: number
  readonly events: PubSub.PubSub<{ readonly seq: number; readonly event: ThreadEvent }>
  session: { readonly api: Session; readonly scope: Scope.Closeable } | null
  /** Stop pressed before the provider accepted the turn. */
  stopRequested: boolean
}

export class Threads extends Context.Service<
  Threads,
  {
    readonly workspace: Stream.Stream<Workspace>
    readonly addProject: (path: string) => Effect.Effect<Project, Rejected>
    /** Only in the app: the folder keeps its own name. */
    readonly renameProject: (id: ProjectId, name: string) => Effect.Effect<void, Rejected>
    /** With its threads. Never touches the folder. */
    readonly deleteProject: (id: ProjectId) => Effect.Effect<void, Rejected>
    readonly createThread: (projectId: ProjectId) => Effect.Effect<Thread, Rejected>
    readonly renameThread: (id: ThreadId, title: string) => Effect.Effect<void, Rejected>
    readonly deleteThread: (id: ThreadId) => Effect.Effect<void, Rejected>
    readonly configureThread: (id: ThreadId, provider: Provider, settings: Settings) => Effect.Effect<void, Rejected>
    readonly listModels: (projectId: ProjectId, provider: Provider) => Effect.Effect<Catalog, Rejected>
    readonly watch: (id: ThreadId) => Stream.Stream<ThreadEvent, Rejected>
    readonly sendTurn: (id: ThreadId, text: string) => Effect.Effect<void, Rejected>
    readonly interrupt: (id: ThreadId) => Effect.Effect<void, Rejected>
    readonly respond: (id: ThreadId, approval: ApprovalId, decision: Decision) => Effect.Effect<void, Rejected>
  }
>()('working-title/backend/Threads') {
  static readonly layer = Layer.effect(
    Threads,
    Effect.gen(function* () {
      const store = yield* Store
      const drivers = yield* Drivers
      const scope = yield* Effect.scope
      const opening = yield* Semaphore.make(1)
      /** So that nothing is added to a project, or its folder again, while it is being deleted. */
      const projects = yield* Semaphore.make(1)
      const live = new Map<ThreadId, Live>()

      // Streamed text is only saved with its finished item, so keep what a quit would cut off.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(live.values(), ({ row, transcript }) =>
          store.saveItems(
            row.id,
            transcript.items.filter((item) => item.status === 'running'),
          ),
        ),
      )

      // In parallel, or a quit with many sessions would run out of time before it has stopped them all.
      const threadScopes = yield* Scope.fork(scope, 'parallel')

      const workspace = yield* SubscriptionRef.make<Workspace>({
        projects: yield* store.projects,
        threads: (yield* store.threads).map(({ id, projectId, provider, settings, title }) => ({
          id,
          projectId,
          provider,
          settings,
          title,
          state: { _tag: 'Idle' },
        })),
      })

      const catalogs = (driver: ProviderDriver) =>
        Cache.makeWith(driver.models, {
          capacity: 100,
          // Not failures: the user may fix those, say by signing in.
          timeToLive: (exit) => (Exit.isSuccess(exit) ? '1 hour' : 0),
        })
      const models = yield* Effect.all({ codex: catalogs(drivers.codex), claude: catalogs(drivers.claude) })

      const findProject = (id: ProjectId) =>
        Effect.suspend(() => {
          const project = SubscriptionRef.getUnsafe(workspace).projects.find((p) => p.id === id)
          return project ? Effect.succeed(project) : new Rejected({ message: 'This project no longer exists.' })
        })

      const patchThread = (id: ThreadId, patch: Partial<Omit<Thread, 'id' | 'projectId'>>) =>
        SubscriptionRef.update(workspace, (w) => ({
          ...w,
          threads: w.threads.map((thread) => (thread.id === id ? { ...thread, ...patch } : thread)),
        }))
      const setState = (id: ThreadId, state: ThreadState) => patchThread(id, { state })
      /** Moves an idle thread to `Starting`; false when it is already busy. */
      const claim = (id: ThreadId) =>
        SubscriptionRef.modify(workspace, (w) => {
          const free = w.threads.some((thread) => thread.id === id && !isActive(thread.state))
          const threads = w.threads.map((t) =>
            free && t.id === id ? { ...t, state: { _tag: 'Starting' } as const } : t,
          )
          return [free, { ...w, threads }]
        })
      const stateOf = (id: ThreadId): ThreadState =>
        SubscriptionRef.getUnsafe(workspace).threads.find((t) => t.id === id)?.state ?? { _tag: 'Idle' }

      const open = Effect.fnUntraced(function* (id: ThreadId) {
        const existing = live.get(id)
        if (existing) return existing
        if (!SubscriptionRef.getUnsafe(workspace).threads.some((thread) => thread.id === id)) return yield* gone
        const row = (yield* store.threads).find((thread) => thread.id === id)
        if (!row) return yield* gone
        // Anything still running was cut off when the app last closed.
        const items = (yield* store.items(id)).map(interruptIfRunning)
        const thread: Live = {
          row,
          scope: yield* Scope.fork(threadScopes, 'parallel'),
          transcript: { items, approvals: [] },
          seq: 0,
          events: yield* PubSub.unbounded<{ readonly seq: number; readonly event: ThreadEvent }>(),
          session: null,
          stopRequested: false,
        }
        live.set(id, thread)
        return thread
      }, opening.withPermit)

      const emit = (thread: Live, event: ThreadEvent) =>
        Effect.suspend(() => {
          thread.transcript = Transcript.apply(thread.transcript, event)
          thread.seq++
          return PubSub.publish(thread.events, { seq: thread.seq, event })
        })

      const putItem = Effect.fnUntraced(function* (thread: Live, item: Item) {
        yield* emit(thread, { _tag: 'ItemUpserted', item })
        // The transcript merges, so save its version rather than the argument.
        const merged = thread.transcript.items.findLast((i) => i.id === item.id)
        if (merged) yield* store.saveItems(thread.row.id, [merged])
      })
      const addItem = (thread: Live, content: ItemContent, status: ItemStatus = 'completed') =>
        putItem(thread, { id: ItemId.make(randomUUID()), status, content })

      const saveRow = (thread: Live, patch: Partial<ThreadRow>) => {
        thread.row = { ...thread.row, ...patch }
        return store.saveThread(thread.row)
      }

      const saveProviderThread = (thread: Live) => {
        const providerThreadId = thread.session?.api.providerThreadId
        return providerThreadId === undefined ||
          (providerThreadId === thread.row.providerThreadId && thread.row.provider === thread.row.providerThreadOf)
          ? Effect.void
          : saveRow(thread, { providerThreadId, providerThreadOf: thread.row.provider })
      }

      const endTurn = Effect.fnUntraced(function* (thread: Live, failure: string | null) {
        for (const approval of thread.transcript.approvals)
          yield* emit(thread, { _tag: 'ApprovalRemoved', id: approval.id })
        for (const item of thread.transcript.items)
          if (item.status === 'running') yield* putItem(thread, interruptIfRunning(item))
        if (failure !== null) yield* addItem(thread, { _tag: 'Notice', text: failure }, 'failed')
        yield* setState(thread.row.id, failure === null ? { _tag: 'Idle' } : { _tag: 'Failed', reason: failure })
      })

      const refreshRunning = (thread: Live) =>
        setState(thread.row.id, { _tag: thread.transcript.approvals.length > 0 ? 'AwaitingApproval' : 'Running' })

      const onEvent = Effect.fnUntraced(function* (thread: Live, event: ProviderEvent) {
        switch (event._tag) {
          case 'TurnStarted':
            // Not earlier: a conversation without a turn can't be resumed.
            yield* saveProviderThread(thread)
            return yield* refreshRunning(thread)
          case 'TurnEnded':
            // The turn may have replaced the conversation.
            yield* saveProviderThread(thread)
            return yield* endTurn(thread, event.failure)
          case 'ItemUpdated':
            return yield* putItem(thread, event.item)
          case 'ItemDelta':
            return yield* emit(thread, event)
          case 'Notice':
            return yield* addItem(thread, { _tag: 'Notice', text: event.text })
          case 'ApprovalRequested':
            yield* emit(thread, { _tag: 'ApprovalAdded', approval: event.approval })
            return yield* refreshRunning(thread)
          case 'ApprovalResolved':
            if (!thread.transcript.approvals.some((a) => a.id === event.id)) return
            yield* emit(thread, { _tag: 'ApprovalRemoved', id: event.id })
            return yield* refreshRunning(thread)
        }
      })

      const connect = Effect.fnUntraced(function* (thread: Live) {
        if (thread.session) return thread.session.api
        const { projectId, provider, providerThreadId, providerThreadOf } = thread.row
        const project = yield* findProject(projectId)
        const sessionScope = yield* Scope.fork(thread.scope)
        const api = yield* drivers[provider]
          .start({ cwd: project.path, resume: provider === providerThreadOf ? providerThreadId : null })
          .pipe(
            Scope.provide(sessionScope),
            Effect.onError((cause) => Scope.close(sessionScope, Exit.failCause(cause))),
          )
        thread.session = { api, scope: sessionScope }
        /** Not after the user picked another agent. */
        const isCurrent = () => thread.session?.api === api

        yield* api.events.pipe(
          Stream.runForEach((event) => (isCurrent() ? onEvent(thread, event) : Effect.void)),
          // The provider is gone: end the turn, and let the next one start a fresh session.
          Effect.catchTag('ProviderError', (error) =>
            isCurrent() && isActive(stateOf(thread.row.id)) ? endTurn(thread, error.message) : Effect.void,
          ),
          Effect.andThen(
            Effect.suspend(() => {
              if (isCurrent()) thread.session = null
              return Effect.forkIn(Scope.close(sessionScope, Exit.void), scope)
            }),
          ),
          Effect.forkIn(sessionScope),
        )
        return api
      })

      const startTurn = Effect.fnUntraced(
        function* (thread: Live, text: string) {
          const session = yield* connect(thread)
          if (thread.stopRequested) return yield* endTurn(thread, null)
          const { provider, providerThreadOf, settings } = thread.row
          const history = provider === providerThreadOf ? null : handOver(thread.transcript.items)
          if (history !== null)
            yield* addItem(thread, {
              _tag: 'Notice',
              text: `${PROVIDER_NAMES[provider]} takes over. It gets the messages above, but not what commands and tools returned.`,
            })
          yield* session.sendTurn(text, settings, history)
          if (thread.stopRequested) yield* session.interrupt
          // From here on Stop goes straight to the session, even if `TurnStarted` is still on its way.
          else if (stateOf(thread.row.id)._tag === 'Starting') yield* refreshRunning(thread)
        },
        (effect, thread) =>
          Effect.catchCause(effect, (cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError('turn failed to start', cause).pipe(
                  // The event stream may have reported the same failure already.
                  Effect.andThen(
                    Effect.suspend(() =>
                      isActive(stateOf(thread.row.id))
                        ? endTurn(thread, Cause.prettyErrors(cause)[0]?.message ?? 'Unknown error')
                        : Effect.void,
                    ),
                  ),
                ),
          ),
      )

      return Threads.of({
        workspace: SubscriptionRef.changes(workspace),

        addProject: Effect.fn('Threads.addProject')(function* (input) {
          const path = yield* Effect.tryPromise({
            try: async () => {
              const resolved = await realpath(input)
              if (!(await stat(resolved)).isDirectory()) throw new Error('not a folder')
              return resolved
            },
            catch: () => new Rejected({ message: `${input} is not a folder.` }),
          })
          const known = SubscriptionRef.getUnsafe(workspace).projects.find((project) => project.path === path)
          if (known) return known
          const project: Project = { id: ProjectId.make(randomUUID()), name: basename(path), path }
          yield* store.addProject(project)
          yield* SubscriptionRef.update(workspace, (w) => ({ ...w, projects: [...w.projects, project] }))
          return project
        }, projects.withPermit),

        createThread: Effect.fn('Threads.createThread')(function* (projectId) {
          yield* findProject(projectId)
          const [latest] = SubscriptionRef.getUnsafe(workspace).threads
          const provider = latest?.provider ?? 'claude'
          // What costs extra is chosen for each thread.
          const settings = latest ? { ...latest.settings, speed: null, ultracode: null } : UNSET
          const row = { id: ThreadId.make(randomUUID()), projectId, provider, settings, title: NEW_THREAD }
          yield* store.saveThread({ ...row, providerThreadId: null, providerThreadOf: null })
          const thread: Thread = { ...row, state: { _tag: 'Idle' } }
          yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: [thread, ...w.threads] }))
          return thread
        }, projects.withPermit),

        renameProject: Effect.fn('Threads.renameProject')(function* (id, input) {
          const name = yield* nameFrom(input)
          yield* findProject(id)
          yield* store.renameProject(id, name)
          yield* SubscriptionRef.update(workspace, (w) => ({
            ...w,
            projects: w.projects.map((project) => (project.id === id ? { ...project, name } : project)),
          }))
        }, projects.withPermit),

        renameThread: Effect.fn('Threads.renameThread')(function* (id, input) {
          const title = yield* nameFrom(input)
          const thread = yield* open(id)
          yield* saveRow(thread, { title })
          yield* patchThread(id, { title })
        }),

        deleteThread: Effect.fn('Threads.deleteThread')(function* (id) {
          const thread = yield* open(id)
          yield* Effect.gen(function* () {
            // First, so that nothing can start or show the thread any more.
            live.delete(id)
            yield* SubscriptionRef.update(workspace, (w) => ({ ...w, threads: w.threads.filter((t) => t.id !== id) }))
            yield* Scope.close(thread.scope, Exit.void)
            yield* store.deleteThread(id)
          }).pipe(Effect.uninterruptible, Effect.forkIn(scope), Effect.flatMap(Fiber.join))
        }),

        deleteProject: Effect.fn('Threads.deleteProject')(
          function* (id) {
            yield* findProject(id)
            const deleted = [...live.values()].filter(({ row }) => row.projectId === id)
            for (const thread of deleted) {
              live.delete(thread.row.id)
              // Whatever its agent still says has nowhere to go.
              thread.session = null
            }
            yield* SubscriptionRef.update(workspace, (w) => ({
              projects: w.projects.filter((project) => project.id !== id),
              threads: w.threads.filter((thread) => thread.projectId !== id),
            }))
            yield* store.deleteProject(id)
            // Agents may take seconds to stop. Nobody has to wait for that.
            for (const thread of deleted) yield* Effect.forkIn(Scope.close(thread.scope, Exit.void), scope)
          },
          opening.withPermit,
          projects.withPermit,
          Effect.uninterruptible,
        ),

        configureThread: Effect.fn('Threads.configureThread')(function* (id, provider, settings) {
          const thread = yield* open(id)
          // In one step, so that no turn can start halfway through.
          const replaced = yield* Effect.suspend(() => {
            if (isActive(stateOf(id))) return new Rejected({ message: 'This thread is still working.' })
            const old = provider === thread.row.provider ? null : thread.session
            if (old) thread.session = null
            thread.row = { ...thread.row, provider, settings }
            return Effect.succeed(old)
          })
          yield* saveRow(thread, {})
          yield* patchThread(id, { provider, settings })
          if (replaced) yield* Effect.forkIn(Scope.close(replaced.scope, Exit.void), scope)
        }),

        listModels: Effect.fn('Threads.listModels')(function* (projectId, provider) {
          const { path } = yield* findProject(projectId)
          return yield* Cache.get(models[provider], path).pipe(
            Effect.mapError((error) => new Rejected({ message: error.message })),
          )
        }),

        watch: (id) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const thread = yield* open(id)
              const subscription = yield* PubSub.subscribe(thread.events)
              const { seq, transcript } = thread
              return Stream.fromSubscription(subscription).pipe(
                Stream.filter((entry) => entry.seq > seq),
                Stream.map((entry) => entry.event),
                Stream.prepend([{ _tag: 'Snapshot', ...transcript } satisfies ThreadEvent]),
              )
            }),
          ),

        sendTurn: Effect.fn('Threads.sendTurn')(function* (id, text) {
          if (text.trim() === '') return yield* new Rejected({ message: 'Write a message first.' })
          const thread = yield* open(id)
          if (!(yield* claim(id))) return yield* new Rejected({ message: 'This thread is still working.' })
          thread.stopRequested = false
          if (thread.row.title === NEW_THREAD) {
            const title = titleFrom(text)
            yield* saveRow(thread, { title })
            yield* patchThread(id, { title })
          }
          yield* addItem(thread, { _tag: 'UserMessage', text })
          yield* Effect.forkIn(startTurn(thread, text), thread.scope)
        }),

        interrupt: Effect.fn('Threads.interrupt')(function* (id) {
          const thread = yield* open(id)
          if (stateOf(id)._tag === 'Starting') {
            thread.stopRequested = true
            return
          }
          if (!thread.session) return
          yield* thread.session.api.interrupt.pipe(Effect.mapError((e) => new Rejected({ message: e.message })))
        }),

        respond: Effect.fn('Threads.respond')(function* (id, approvalId, decision) {
          const thread = yield* open(id)
          if (!thread.session || !thread.transcript.approvals.some((approval) => approval.id === approvalId))
            return yield* new Rejected({ message: 'This request is no longer waiting for an answer.' })
          yield* thread.session.api
            .respond(approvalId, decision)
            .pipe(Effect.mapError((e) => new Rejected({ message: e.message })))
          yield* onEvent(thread, { _tag: 'ApprovalResolved', id: approvalId })
        }),
      })
    }),
  )
}

const interruptIfRunning = (item: Item): Item => (item.status === 'running' ? { ...item, status: 'interrupted' } : item)
