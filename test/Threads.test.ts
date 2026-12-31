import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Queue, Schedule, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Accounts } from '../src/backend/Accounts.ts'
import { AppTools } from '../src/backend/appTools/access.ts'
import { Desktop } from '../src/backend/Desktop.ts'
import {
  type AroundCommand,
  Drivers,
  type ProviderDriver,
  ProviderError,
  type ProviderEvent,
} from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { gitHandlers } from '../src/backend/git/handlers.ts'
import { Images } from '../src/backend/Images.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Memory, type Seen } from '../src/backend/Memory.ts'
import { repoRoot } from '../src/backend/SharedContext.ts'
import { Store } from '../src/backend/Store.ts'
import { scratchHandlers } from '../src/backend/scratch.ts'
import { Threads, UndoPatience } from '../src/backend/Threads.ts'
import { Watch } from '../src/backend/Watch.ts'
import { markAsFork } from '../src/backend/worktrees/head.ts'
import { agreeTo, listHeldBack, type Whose } from '../src/backend/worktrees/heldBack.ts'
import {
  AccountId,
  type AccountStatus,
  ApprovalId,
  askedAt,
  type Failure,
  type Grant,
  type ImageId,
  type Item,
  ItemId,
  isActive,
  isRestoring,
  type Permission,
  type PlanUse,
  SCRATCH,
  type Settings,
  type ThreadEvent,
  type ThreadId,
  type ThreadState,
  UNSET,
  type Worktree,
} from '../src/shared/domain.ts'
import { SET_BY_AGENT } from '../src/shared/followUp.ts'
import { GO_ON, stoppedBy, unsentIn } from '../src/shared/limits.ts'
import { listNow } from '../src/shared/oneByOne.ts'
import { askingIn, repliesIn } from '../src/shared/openQuestions.ts'
import { Rejected } from '../src/shared/rejected.ts'
import * as Transcript from '../src/shared/transcript.ts'
import { soon } from './soon.ts'

const [CODEX, CLAUDE] = [AccountId.make('codex'), AccountId.make('claude')]

const MODEL = {
  id: 'sol',
  name: 'Sol',
  efforts: [],
  defaultEffort: null,
  speeds: [],
  defaultSpeed: 'standard',
  ultracode: false,
}

/** Puts files back after a look at which. */
const putBack = (threads: Threads['Service'], id: ThreadId, message: ItemId) =>
  Effect.flatMap(threads.previewRestore(id, message), ({ changes }) => threads.restoreFiles(id, message, changes))

/** A driver the test controls step by step. */
/** What Claude does when it is put back to a step. */
const DID = { _tag: 'Command', command: 'gh pr create --draft', output: '' } as const
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'threads-'))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const calls: Array<string> = []
  /** Who was asked how full the plan is. Apart from `calls`, as each message of the user asks. */
  const readings: Array<string> = []
  const sentWith: Array<Settings> = []
  /** Of each message, whether the agent was told that the user sent it. */
  const own: Array<boolean> = []
  const alone: Array<boolean> = []
  const permissions: Array<Permission> = []
  const granted: Array<ReadonlyArray<Grant>> = []
  /** Whose code each agent was started for. */
  const whoseCodes: Array<Whose> = []
  /** Whether it may look in earlier chats. */
  const looksBack: Array<boolean | undefined> = []
  /** The same for what each message was checked against. */
  const checked: Array<boolean> = []
  /** When the only file of the shared memory last changed. */
  const memory = {
    dir: '/memory',
    changed: 0,
    began: null as number | null,
    seen: null as Seen | null,
    stuck: false,
    /** Until this, checking takes. */
    slow: null as Deferred.Deferred<void> | null,
    /** Until this, making Claude's folder the memory takes. */
    switches: null as Deferred.Deferred<void> | null,
    moved: [] as Array<ReadonlyArray<string>>,
    /** The repos whose memory is Claude's own. */
    claudes: [] as Array<string>,
  }
  const environments: Array<Env | undefined> = []
  /** What each agent would be told again once its conversation was shortened. */
  const reminders: Array<Effect.Effect<string>> = []
  /** What the agent that started last does before each command line. */
  const around = { command: undefined as AroundCommand | undefined }
  /** What the provider calls the conversation, and how long it takes to close. */
  /** Whether the agent takes messages while it works. */
  const steering = { works: false }
  /** What the agent does with the next message, once it does. */
  const taking = { slow: null as Deferred.Deferred<void, ProviderError> | null }
  /** What a running agent says of its plan. Null for one that can't. */
  const plan = { told: null as Effect.Effect<PlanUse, ProviderError> | null }
  /** Whether the agent left something running, and what it takes to find that out. */
  const leftRunning = { is: false, looking: Effect.void }
  const conversation = { id: 'provider-1', closing: null as Duration.Duration | null }
  /** Whether the agent has lost its old conversations. */
  const forgotten = { is: false, stuck: null as Deferred.Deferred<void> | null }
  /** Whether the agent can copy a conversation. */
  const copying = { fails: false }
  /** Keeps tools such as git waiting. */
  const tools = {
    held: null as Deferred.Deferred<void> | null,
    /** What GitHub answers. */
    gh: null as ((input: string) => unknown) | null,
  }
  /** What more is installed for the agents. */
  const installed: Array<string> = []
  const ready = yield* Deferred.make<void, ProviderError>()
  let events = yield* Queue.make<ProviderEvent, ProviderError>()
  /** Whether listing models works. */
  const listing = { fails: false, isEmpty: false }
  /** What the agent says about its sign-in, and whether it can sign out. */
  const login = { status: { _tag: 'SignedOut', command: null } as AccountStatus, stuck: false }
  /** Empty for the user's own account. */
  const folderOf = (home: string | null) => {
    if (home === null) return ''
    assert.strictEqual(statSync(home).mode & 0o777, 0o700)
    return `in ${basename(home)} `
  }
  const driver = (name: string): ProviderDriver => ({
    startAlone: () => new ProviderError({ message: 'Not here.' }),
    status: (home) => Effect.sync(() => (home === null ? { _tag: 'SignedIn', as: 'me' } : login.status)),
    signIn: (home, codes) =>
      Stream.concat(
        Stream.succeed({ _tag: 'Link', url: 'https://example.com' } as const),
        codes.pipe(
          Stream.take(1),
          Stream.tap((code) =>
            Effect.sync(() => {
              calls.push(`${name}${folderOf(home)}code ${code}`)
              if (code !== 'useless') login.status = { _tag: 'SignedIn', as: code }
            }),
          ),
          Stream.drain,
        ),
      ).pipe(Stream.ensuring(Effect.sync(() => calls.push('sign-in over')))),
    signOut: (home) =>
      Effect.suspend(() => {
        calls.push(`${name}${folderOf(home)}sign out`)
        return login.stuck ? new ProviderError({ message: 'offline' }) : Effect.void
      }),
    models: (cwd, home) =>
      Effect.suspend(() => {
        calls.push(`${name}${folderOf(home)}models ${cwd === realpathSync(dir)}`)
        return listing.fails
          ? new ProviderError({ message: 'not signed in' })
          : Effect.succeed({ models: listing.isEmpty ? [] : [MODEL], defaults: UNSET })
      }),
    skills: (cwd) => Effect.succeed([`${name}skill`, ...installed].map((name) => ({ name, description: cwd }))),
    draft: () => Effect.succeed(''),
    search: () => Stream.empty,
    conversations: () => Effect.succeed([]),
    adopt: () => new ProviderError({ message: 'none' }),
    ...(name === 'claude ' && {
      askAgain: ({ home, providerThreadId, settings, step, whose }) =>
        Effect.suspend(() => {
          calls.push(`${name}${folderOf(home)}again ${providerThreadId} ${step} ${whose} ${settings.model}`)
          return step === 'gone' ? new ProviderError({ message: 'No such step.' }) : Effect.succeed([DID])
        }),
    }),
    copyUpTo: ({ message, providerThreadId, reply }, cwd) =>
      Effect.suspend(() => {
        calls.push(`${name}copy ${providerThreadId} ${message} ${reply} ${cwd}`)
        return copying.fails ? new ProviderError({ message: 'no' }) : Effect.succeed('copied')
      }),
    usage: (home) =>
      Effect.sync(() => {
        readings.push(`${name}${folderOf(home)}usage`)
        return { limits: [], allowed: true }
      }),
    start: ({ aroundCommand, env, grants, home, permission, reminder, resume, whose }) =>
      Effect.gen(function* () {
        environments.push(env)
        if (reminder) reminders.push(reminder)
        around.command = aroundCommand
        permissions.push(permission)
        granted.push(grants)
        whoseCodes.push(whose)
        calls.push(`${name}${folderOf(home)}start ${resume}`)
        yield* Effect.addFinalizer(() => {
          const close = Effect.sync(() => calls.push('closed'))
          return conversation.closing ? Effect.delay(close, conversation.closing) : close
        })
        yield* Deferred.await(ready)
        if (resume !== null && forgotten.is) return yield* new ProviderError({ message: 'not found', isLost: true })
        if (forgotten.stuck) yield* Deferred.await(forgotten.stuck)
        events = yield* Queue.make<ProviderEvent, ProviderError>()
        return {
          get providerThreadId() {
            return conversation.id
          },
          events: Stream.fromQueue(events),
          sendTurn: (text, settings, before, images = [], planning = false, _id, isOwn = false, isAlone = false) =>
            Effect.suspend(() => {
              calls.push(`${planning ? 'plan ' : ''}turn ${[...before, text, ...images].join(' ')}`)
              sentWith.push(settings)
              own.push(isOwn)
              alone.push(isAlone)
              const { slow } = taking
              taking.slow = null
              return slow ? Deferred.await(slow) : Effect.void
            }),
          steer: (_, text, images) =>
            Effect.suspend(() => {
              if (!steering.works) return new ProviderError({ message: 'not now' })
              calls.push(`steer ${[text, ...images].join(' ')}`)
              return Effect.void
            }),
          interrupt: Effect.sync(() => void calls.push('interrupt')),
          ...(plan.told && { usage: plan.told }),
          stopTask: (task) => Effect.sync(() => void calls.push(`stop ${task}`)),
          askSide: (question, earlier) =>
            Effect.suspend(() => {
              calls.push(`aside ${[...earlier.map(({ answer }) => answer), question].join(' ')}`)
              return question === 'fail' ? new ProviderError({ message: 'Needs a tool.' }) : Effect.succeed('Yes.')
            }),
          isNeeded: Effect.suspend(() => Effect.map(leftRunning.looking, () => leftRunning.is)),
          respond: (id, answer) => Effect.sync(() => void calls.push(`respond ${id} ${JSON.stringify(answer)}`)),
        }
      }),
  })
  /** Starts the service on the same database, as a new launch of the app would. */
  const launch = Effect.gen(function* () {
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        Threads.layer.pipe(
          Layer.provideMerge(Accounts.layer(join(dir, 'accounts'))),
          Layer.provide(
            Layer.succeed(Drivers, { codex: driver(''), claude: driver('claude '), local: driver('local ') }),
          ),
          Layer.provide(
            Layer.succeed(Memory, {
              check: (_, seen, began, leavesOut) =>
                Effect.gen(function* () {
                  checked.push(leavesOut)
                  if (memory.slow) yield* Deferred.await(memory.slow)
                  memory.began = began
                  memory.seen = seen
                  const news = seen?.a === memory.changed ? null : `news ${memory.changed}`
                  const first = seen?.['project instructions at first'] ?? `${memory.changed}`
                  const project = {
                    'project instructions': `${memory.changed}`,
                    'project instructions at first': first,
                  }
                  return { dir: memory.dir, seen: { a: memory.changed, ...project }, news }
                }),
              leave: () => Effect.succeed((seen) => seen),
              move: (...paths) =>
                Effect.suspend(() => {
                  if (memory.stuck) return new Rejected({ message: 'disk full' })
                  memory.moved.push(paths)
                  return Effect.void
                }),
              dirOf: (cwd) => Effect.orDie(repoRoot(cwd)),
              useClaudes: (cwd) =>
                Effect.gen(function* () {
                  if (memory.switches) yield* Deferred.await(memory.switches)
                  memory.claudes.push(yield* Effect.orDie(repoRoot(cwd)))
                }),
            }),
          ),
          Layer.provide(
            Layer.effect(
              Exec,
              Effect.map(Exec, ({ run }) => ({
                run: (...asked: Parameters<typeof run>) =>
                  Effect.suspend(() =>
                    asked[0] === 'gh' && tools.gh
                      ? Effect.succeed({ code: 0, stdout: JSON.stringify(tools.gh(asked[2].input ?? '')), stderr: '' })
                      : tools.held
                        ? Effect.andThen(Deferred.await(tools.held), run(...asked))
                        : run(...asked),
                  ),
              })),
            ).pipe(
              Layer.provide(Exec.layer),
              Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))),
            ),
          ),
          Layer.provideMerge(Images.layer(join(dir, 'images'))),
          Layer.provide(
            Layer.succeed(AppTools, {
              admit: (_, __, is) =>
                Effect.sync(() => {
                  looksBack.push(is)
                  return null
                }),
              serve: () => {},
            }),
          ),
          Layer.provide(Store.layer(join(dir, 'data.db'))),
        ),
      ),
      scope,
    )
    return {
      accounts: Context.get(context, Accounts),
      images: Context.get(context, Images),
      threads: Context.get(context, Threads),
      quit: Scope.close(scope, Exit.void),
    }
  })
  return {
    dir,
    calls,
    sentWith,
    own,
    alone,
    permissions,
    granted,
    whoseCodes,
    looksBack,
    environments,
    checked,
    memory,
    listing,
    login,
    conversation,
    steering,
    taking,
    plan,
    leftRunning,
    forgotten,
    copying,
    tools,
    installed,
    readings,
    ready,
    reminders,
    around,
    launch,
    emit: (event: ProviderEvent) => Queue.offer(events, event),
    /** The same for the agent that started last, also once another has. */
    emitter: () => {
      const own = events
      return (event: ProviderEvent) => Queue.offer(own, event)
    },
    crash: () => Queue.fail(events, new ProviderError({ message: 'gone' })),
  }
})

/** A question that the agent goes on without. */
const ASKS: ProviderEvent = {
  _tag: 'ItemUpdated',
  item: {
    id: ItemId.make('asks'),
    status: 'completed',
    content: {
      _tag: 'AgentMessage',
      text: 'Which database?',
      asks: [{ id: 'db', text: 'Which database?', options: [], many: false, open: true, secret: false }],
    },
  },
}

type Service = Threads['Service']
const stateIs = (threads: Service, id: ThreadId, tag: ThreadState['_tag']) =>
  threads.workspace.pipe(
    Stream.takeUntil((w) => w.threads.find((t) => t.id === id)?.state._tag === tag),
    Stream.runDrain,
    soon,
  )
/** Signs in, and goes on once the agent has said where. */
const signingIn = Effect.fnUntraced(function* (threads: Service, id: AccountId) {
  const asked = yield* Deferred.make<void>()
  const steps = threads.signIn(id).pipe(Stream.tap(() => Deferred.succeed(asked, undefined)))
  const fiber = yield* Effect.forkChild(Stream.runCollect(steps))
  yield* Deferred.await(asked).pipe(soon)
  return fiber
})
/** Waits until that is the last thing the agent was asked or did. */
const callIs = (calls: ReadonlyArray<string>, call: string) =>
  Effect.suspend(() => (calls.at(-1) === call ? Effect.void : Effect.fail('not yet'))).pipe(
    Effect.retry(Schedule.spaced('5 millis')),
    soon,
  )
const snapshot = (threads: Service, id: ThreadId) =>
  threads.watch(id).pipe(
    Stream.take(1),
    Stream.runCollect,
    Effect.map((events) => events.reduce(Transcript.apply, Transcript.empty)),
  )
const snapshotIs = (threads: Service, id: ThreadId, is: (now: Transcript.Transcript) => boolean) =>
  threads.watch(id).pipe(
    Stream.scan(() => Transcript.empty, Transcript.apply),
    Stream.takeUntil(is),
    Stream.runDrain,
    soon,
  )
const newThread = Effect.fnUntraced(function* (threads: Service, dir: string) {
  const project = yield* threads.addProject(dir)
  const { id } = yield* threads.createThread(project.id)
  yield* threads.configureThread(id, CODEX, UNSET)
  return id
})
const reply = (status: Item['status'], text: string): Item => ({
  id: ItemId.make('r'),
  status,
  content: { _tag: 'AgentMessage', text },
})

/** As on a full disk, or whatever else keeps the database from being written. */
const breaking = (dir: string) => {
  const db = new DatabaseSync(join(dir, 'data.db'))
  return {
    fail: (table: 'items' | 'threads', why = 'database or disk is full') =>
      db.exec(`CREATE TRIGGER broken BEFORE INSERT ON ${table} BEGIN SELECT RAISE(FAIL, '${why}'); END`),
    mend: () => db.exec('DROP TRIGGER broken'),
  }
}

/** Takes back what migrations 10 and 11 did, except to the threads. */
const withoutSearch = (db: DatabaseSync) =>
  db.exec(`DROP TRIGGER items_added; DROP TRIGGER items_changed; DROP TRIGGER items_deleted;
    DROP TABLE item_search; DROP VIEW item_texts; ALTER TABLE items DROP COLUMN at; DROP TABLE settings`)

/** The same for migrations 15 and 43. */
const withoutStart = (db: DatabaseSync) =>
  db.exec(
    'DROP TABLE templates; DROP TABLE pairs; DROP TABLE compared; DROP TABLE forks; ALTER TABLE projects DROP COLUMN branchPattern',
  )

/** The same for migrations 16, 19 and 20. */
const withoutUsage = (db: DatabaseSync) =>
  db.exec(
    'DROP TABLE brought_in; DROP TABLE token_usage; DROP TABLE token_totals; ALTER TABLE projects DROP COLUMN allowed',
  )

/** The same for migration 17. */
const withoutCare = (db: DatabaseSync) => db.exec('DROP TABLE care; ALTER TABLE projects DROP COLUMN checkCommand')

/** The same for migration 22. */
const withoutWork = (db: DatabaseSync) =>
  db.exec(`DROP TABLE ports; DROP INDEX items_by_time;
    ALTER TABLE projects DROP COLUMN ports; ALTER TABLE projects DROP COLUMN ticketAddress`)

/** The same for migration 44, and 75 to 77 and 81. */
const withoutRules = (db: DatabaseSync) =>
  db.exec(`ALTER TABLE brought_in DROP COLUMN at; DROP TABLE set_aside; ALTER TABLE threads DROP COLUMN short; ALTER TABLE threads DROP COLUMN wholes; DROP TABLE runs; DROP TABLE never_rules; DROP TABLE lookouts; DROP TABLE second_answers; DROP TABLE reviewers; DROP TABLE seen_pull_requests; ALTER TABLE threads DROP COLUMN reviewOf; ALTER TABLE threads DROP COLUMN moves;
    ALTER TABLE projects DROP COLUMN bots; ALTER TABLE projects DROP COLUMN checkOffers`)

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

  it.live('reads one chat as it reads them all', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { quit, threads } = yield* launch
      const [id] = [yield* newThread(threads, dir), yield* newThread(threads, dir)]
      yield* quit
      const file = join(dir, 'data.db')
      const old = new DatabaseSync(file)
      old.prepare('UPDATE threads SET settings = ? WHERE id = ?').run(JSON.stringify({ ...UNSET, effort: 'ultra' }), id)
      old.close()
      yield* Effect.gen(function* () {
        const store = yield* Store
        const one = yield* store.thread(id)
        assert.isTrue(one?.settings.ultracode)
        assert.deepStrictEqual(
          one,
          (yield* store.threads).find((row) => row.id === id),
        )
        assert.isUndefined(yield* store.thread('gone' as ThreadId))
      }).pipe(Effect.provide(Store.layer(file)))
    }),
  )

  it.live('has one project of its own, which stays', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const folder = join(dir, 'scratch')
      const scratch = yield* scratchHandlers(folder).pipe(Effect.provideService(Threads, threads))
      const ask = scratch.CreateScratchChat()
      const first = yield* ask
      // As if the user had tidied it away.
      rmSync(folder, { recursive: true })
      const second = yield* ask
      assert.isTrue(existsSync(folder))
      assert.deepStrictEqual([first.projectId, second.projectId], [SCRATCH, SCRATCH])
      const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
      assert.deepStrictEqual(
        workspace?.projects.map(({ id, name }) => [id, name]),
        [[SCRATCH, 'Scratch']],
      )
      for (const change of [threads.renameProject(SCRATCH, 'Mine'), threads.deleteProject(SCRATCH)])
        assert.include((yield* Effect.flip(change)).message, 'part of the app')
    }),
  )

  it.live('knows whether an agent works in a checkout, also in one of another project', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const shop = join(realpathSync(dir), 'shop')
      const [web, own] = [join(shop, 'packages/web'), join(realpathSync(dir), 'shop-x')]
      mkdirSync(web, { recursive: true })
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: shop })
      git('init', '-qb', 'main')
      git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'First')
      git('worktree', 'add', '-q', '-b', 'x', own)
      const { IsWorkedIn } = yield* gitHandlers.pipe(
        Effect.provideService(Threads, threads),
        Effect.provide([
          Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env)))),
          Layer.succeed(Desktop, {} as Desktop['Service']),
          Layer.succeed(Watch, { changes: () => Stream.empty }),
        ]),
      )
      const outer = yield* newThread(threads, shop)
      const inner = yield* newThread(threads, web)
      const { projectId } = yield* threads.findThread(outer)
      const apart = yield* threads.createThread(projectId, { worktree: { path: own, base: null } })
      yield* threads.configureThread(apart.id, CODEX, UNSET)
      const worked = Effect.forEach([outer, inner, apart.id, null], (threadId) =>
        Effect.flatMap(threadId === null ? Effect.succeed({ projectId }) : threads.findThread(threadId), (at) =>
          IsWorkedIn({ place: { projectId: at.projectId, threadId } }),
        ),
      )
      assert.deepStrictEqual(yield* worked, [false, false, false, false])
      const cases: ReadonlyArray<readonly [ThreadId, Array<boolean>]> = [
        [outer, [true, true, false, true]],
        [inner, [true, true, false, true]],
        [apart.id, [false, false, true, false]],
      ]
      for (const [id, expected] of cases) {
        yield* threads.sendTurn(id, 'go')
        yield* stateIs(threads, id, 'Running')
        assert.deepStrictEqual(yield* worked, expected)
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      }
    }),
  )

  it.live('tells the agent which chat it is, for what its commands start', () =>
    Effect.gen(function* () {
      const { calls, dir, environments, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* callIs(calls, 'turn a')
      assert.deepStrictEqual(environments, [{ HEARTHSIDE_CHAT: id }])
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
      conversation.closing = Duration.seconds(1)
      const { quit, threads } = yield* launch
      for (let i = 0; i < 5; i++) {
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
      }
      const [took] = yield* Effect.timed(quit)
      assert.strictEqual(calls.filter((call) => call === 'closed').length, 5)
      // One after the other would take five.
      assert.isBelow(Duration.toMillis(took), 4_000)
    }),
  )

  /** What the chat shows of its messages, and what Stop left there. */
  const shownIn = (threads: Service, id: ThreadId) =>
    Effect.map(snapshot(threads, id), ({ items }) =>
      items.flatMap(({ content, status }) => ('text' in content ? [`${content.text} ${status}`] : [])),
    )

  it.live('stops a turn at once whose agent never gets ready, and starts the next after that one is gone', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      conversation.closing = Duration.seconds(1)
      yield* threads.sendTurn(id, 'a')
      yield* callIs(calls, 'start null')
      yield* threads.interrupt(id)
      yield* stateIs(threads, id, 'Idle')
      // It didn't wait for the agent to go either.
      assert.deepStrictEqual(calls, ['start null'])
      assert.deepStrictEqual(yield* shownIn(threads, id), ['a interrupted', 'Stopped. completed'])

      yield* threads.sendTurn(id, 'b')
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(calls.slice(0, 3), ['start null', 'closed', 'start null'])
      assert.lengthOf(calls, 4)
      assert.match(calls[3] ?? '', /^turn .*b$/s)
    }),
  )

  it.live('stops a turn at once that waits for the agent before it to go', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      conversation.closing = Duration.seconds(1)
      yield* threads.sendTurn(id, 'a')
      yield* callIs(calls, 'start null')
      yield* threads.interrupt(id)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.sendTurn(id, 'b')
      yield* threads.interrupt(id)
      yield* stateIs(threads, id, 'Idle')
      yield* Deferred.succeed(ready, undefined)
      yield* callIs(calls, 'closed')
      // No agent for the second one.
      assert.deepStrictEqual(calls, ['start null', 'closed'])
    }),
  )

  it.live('ends a turn once when its agent gets ready just as it is stopped', () =>
    Effect.gen(function* () {
      for (const isReadyFirst of [true, false]) {
        const { calls, dir, launch, ready } = yield* setup
        const { threads } = yield* launch
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'a')
        yield* callIs(calls, 'start null')
        const both = [Deferred.succeed(ready, undefined), threads.interrupt(id)]
        yield* Effect.all(isReadyFirst ? both : both.reverse())
        yield* stateIs(threads, id, 'Idle')
        yield* Effect.sleep('100 millis')
        assert.notInclude(calls.join(), 'turn')
        assert.deepStrictEqual(yield* shownIn(threads, id), ['a interrupted', 'Stopped. completed'])
      }
    }),
  )

  it.live('stops a turn at once that begins a new conversation because the old one is lost', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, forgotten, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit
      calls.length = 0
      forgotten.is = true
      forgotten.stuck = yield* Deferred.make<void>()
      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'b')
      yield* callIs(calls, 'start null')
      yield* threads.interrupt(id)
      yield* stateIs(threads, id, 'Idle')
      yield* callIs(calls, 'closed')
      assert.deepStrictEqual(calls, ['start provider-1', 'closed', 'start null', 'closed'])
    }),
  )

  it.live('sends what can’t wait after a Stop, and says that the message before it never went', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* callIs(calls, 'start null')
      yield* threads.interrupt(id)
      yield* threads.queueMessage(id, { text: 'b', images: [] }, 'now')
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Running')
      assert.include(yield* shownIn(threads, id), 'a interrupted')
      assert.lengthOf(
        calls.filter((call) => call.startsWith('turn')),
        1,
      )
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

  it.live('keeps answers, but no secrets, and only plans until it is told not to', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.setPlanning(id, true)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      assert.include(calls, 'plan turn a')
      assert.include((yield* Effect.flip(first.threads.setPlanning(id, false))).message, 'still working')
      const question = { text: 'Which?', options: [], many: false, open: true, secret: false }
      const questions = [
        { ...question, id: 'x' },
        { ...question, id: 'y', secret: true },
        { ...question, id: 'z' },
      ]
      const answers = { x: ['1', '2'], y: ['hunter2'] }
      for (const n of ['1', '2']) {
        const approval = { _tag: 'Questions', id: ApprovalId.make(n), questions } as const
        yield* emit({ _tag: 'ApprovalRequested', approval })
        yield* stateIs(first.threads, id, 'AwaitingApproval')
        yield* first.threads.respond(id, approval.id, n === '1' ? answers : 'decline')
        yield* stateIs(first.threads, id, 'Running')
      }
      assert.include(calls, `respond 1 ${JSON.stringify(answers)}`)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit

      const { threads } = yield* launch
      const items = (yield* snapshot(threads, id)).items.filter(({ content }) => content._tag === 'Answers')
      assert.deepStrictEqual(
        items.map(({ content, status }) => [
          status,
          content._tag === 'Answers' && content.answers.map(({ answer }) => answer),
        ]),
        [
          ['completed', ['1, 2', '••••', null]],
          ['declined', [null, null, null]],
        ],
      )
      assert.isTrue((yield* threadOf(threads, id))?.planning)
      yield* threads.setPlanning(id, false)
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      assert.include(calls, 'turn b')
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
      const approval = { _tag: 'Action' as const, title: 't', detail: 'd', reason: null, options: ['accept'] as const }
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

  for (const account of [CLAUDE, CODEX])
    it.live(`passes on why the user said no: ${account}`, () =>
      Effect.gen(function* () {
        const { calls, dir, emit, launch, ready, reminders } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const { threads } = yield* launch
        const id = yield* newThread(threads, dir)
        yield* threads.configureThread(id, account, UNSET)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        const rest = {
          title: 'Run this command?',
          detail: 'npm i',
          reason: null,
          options: ['accept', 'decline'],
        } as const
        const approval = { _tag: 'Action', id: ApprovalId.make('1'), ...rest } as const
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'ApprovalRequested', approval })
        yield* stateIs(threads, id, 'AwaitingApproval')
        const refusal = { _tag: 'Refusal', because: 'Use pnpm.' } as const
        yield* threads.respond(id, approval.id, refusal)
        yield* stateIs(threads, id, 'Running')
        const { items } = yield* snapshot(threads, id)
        const answers = items.filter(({ content }) => content._tag === 'Answers')
        const since = () => calls.slice(calls.findIndex((call) => call.startsWith('respond')))
        if (account === CLAUDE) {
          assert.deepStrictEqual(since(), [`respond 1 ${JSON.stringify(refusal)}`])
          assert.deepStrictEqual(
            answers.map(({ content }) => content),
            [{ _tag: 'Answers', answers: [{ question: 'Run this command? npm i', answer: 'Use pnpm.' }] }],
          )
          const reminder = yield* reminders.at(-1) ?? Effect.succeed('')
          assert.match(reminder, /\n\na\n\n---\n\n\(on a question card\) Run this command\? npm i → Use pnpm\.$/)
          return
        }
        // Codex has no place for a reason, so its turn makes room for a message.
        assert.deepStrictEqual(since(), ['respond 1 "decline"', 'interrupt'])
        assert.deepStrictEqual(answers, [])
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* Effect.suspend(() => (calls.at(-1)?.startsWith('turn') ? Effect.void : Effect.fail('not yet'))).pipe(
          Effect.retry(Schedule.spaced('5 millis')),
          soon,
        )
        assert.lengthOf(since(), 3)
        assert.match(since()[2] ?? '', /Use pnpm\.$/)
        assert.deepStrictEqual((yield* threads.findThread(id)).queue, [])
      }),
    )

  it.live('keeps a line for each issue that a loop made, once', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready, tools } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const since = Date.now()
      const wrote = {
        viewerDidAuthor: true,
        createdAt: new Date(since).toISOString(),
        lastEditedAt: null,
        editor: null,
      }
      tools.gh = (input) => {
        const urls = Object.entries(JSON.parse(input).variables)
        const issues = urls.map(([name, url]) => {
          const title = `Bug ${String(url).split('/').at(-1)}`
          return [name, { __typename: 'Issue', url, title, body: 'From a file.', ...wrote }]
        })
        return { data: { viewer: { login: 'me' }, ...Object.fromEntries(issues) } }
      }
      const url = 'https://github.com/acme/shop/issues'
      const call = {
        _tag: 'Command',
        output: `${url}/1\n${url}/2\n${url}/3\n`,
        since,
        line: 'make',
        step: null,
      } as const
      const titles = Effect.map(snapshot(threads, id), ({ items }) =>
        items.flatMap(({ content }) => (content._tag === 'Sent' ? [content.title] : [])),
      )
      yield* emit({ _tag: 'CallEnded', call })
      yield* Effect.sleep('200 millis')
      assert.deepStrictEqual(yield* titles, ['Bug 1', 'Bug 2', 'Bug 3'])
      // Such as `gh issue view 3` right after.
      yield* emit({ _tag: 'CallEnded', call: { ...call, output: `${url}/3` } })
      yield* Effect.sleep('200 millis')
      assert.lengthOf(yield* titles, 3)
    }),
  )

  it.live('keeps what was pushed and written elsewhere, with its step, once a turn', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const step = ItemId.make('step')
      const path = join(homedir(), 'no such folder/a.ts')
      const edit = { _tag: 'Edit', files: [{ path }, { path: 'a.ts' }], step } as const
      const output = 'To github.com:acme/shop.git\n * [new tag]         v1 -> v1'
      yield* emit({ _tag: 'CallEnded', call: { ...edit, step: null } })
      yield* Effect.sleep('200 millis')
      yield* emit({ _tag: 'CallEnded', call: edit })
      yield* emit({
        _tag: 'CallEnded',
        call: { _tag: 'Command', line: 'git push --tags', output, since: Date.now(), step },
      })
      yield* Effect.sleep('300 millis')
      const { items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(
        items.flatMap(({ content }) => (content._tag === 'Did' ? [content] : [])),
        [
          { _tag: 'Did', deed: { _tag: 'Wrote', path } },
          { _tag: 'Did', deed: { _tag: 'Pushed', how: 'tag', ref: 'v1' }, step },
        ],
      )
    }),
  )

  it.live('keeps a line of what others got, with where a ticket is', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.exec("UPDATE projects SET ticketAddress = 'https://acme.atlassian.net/browse/{{TICKET}}'")
      db.close()
      const input = { issueIdOrKey: 'AB-1', commentBody: 'Done.' }
      yield* emit({
        _tag: 'CallEnded',
        call: { _tag: 'Tool', tool: 'addCommentToJiraIssue', input, output: '' },
      })
      yield* emit({ _tag: 'CallEnded', call: { _tag: 'Tool', tool: 'getJiraIssue', input, output: '' } })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const sent = (yield* snapshot(threads, id)).items.filter(({ content }) => content._tag === 'Sent')
      assert.deepStrictEqual(
        sent.map(({ content }) => content),
        [{ _tag: 'Sent', what: 'comment', on: 'AB-1', text: 'Done.', url: 'https://acme.atlassian.net/browse/AB-1' }],
      )
    }),
  )

  it.live('asks with nothing in the text that can’t be seen', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const hidden = {
        title: 'Run\u200b?',
        detail: 'echo \u2067 done ; rm -rf work #\u2069',
        reason: 'why\u001b[0m',
        by: 'Look\u202e',
      }
      const changes = [{ path: 'a\u202egnp.sh', kind: 'add', diff: 'make # \u2067 ; rm -rf work' }] as const
      const message = { about: 'to: b\u202ea', text: 'Hi\u200b', canChange: true } as const
      const what = { ...hidden, changes, message, options: ['accept' as const] }
      const approval = { _tag: 'Action', id: ApprovalId.make('1'), ...what } as const
      yield* emit({ _tag: 'ApprovalRequested', approval })
      yield* stateIs(threads, id, 'AwaitingApproval')
      assert.deepInclude((yield* snapshot(threads, id)).approvals[0], {
        title: 'Run\\u{200b}?',
        detail: 'echo \\u{2067} done ; rm -rf work #\\u{2069}',
        reason: 'why\\u{1b}[0m',
        by: 'Look\\u{202e}',
        changes: [{ path: 'a\\u{202e}gnp.sh', kind: 'add', diff: 'make # \\u{2067} ; rm -rf work' }],
        // Nor is it offered to change what has more in it than the box would show.
        message: { about: 'to: b\\u{202e}a', text: 'Hi\\u{200b}' },
      })
      const rewritten = { _tag: 'Rewritten', text: 'Hi' } as const
      const { message: said } = yield* Effect.flip(threads.respond(id, approval.id, rewritten))
      assert.strictEqual(said, 'This can’t be sent with another text.')
    }),
  )

  it.live('runs a command that the project allows without asking, in all its chats', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const ask = (n: string, line: string) =>
        emit({
          _tag: 'ApprovalRequested',
          approval: {
            _tag: 'Action',
            id: n as never,
            title: 't',
            detail: line,
            reason: null,
            options: ['accept', 'decline'],
          },
          command: { line, cwd: null },
        })
      yield* ask('1', 'npm test -- a')
      yield* stateIs(threads, id, 'AwaitingApproval')
      const [approval] = (yield* snapshot(threads, id)).approvals
      assert.deepInclude(approval, { rules: ['npm test'], options: ['accept', 'acceptInProject', 'decline'] })
      yield* threads.respond(id, '1' as never, 'acceptInProject')
      yield* stateIs(threads, id, 'Running')
      yield* ask('2', 'npm test -- b')
      yield* ask('3', 'npm test && rm -rf b')
      yield* stateIs(threads, id, 'AwaitingApproval')
      const { approvals } = yield* snapshot(threads, id)
      assert.lengthOf(approvals, 1)
      assert.deepInclude(approvals[0], { detail: 'npm test && rm -rf b', options: ['accept', 'decline'] })
      // The agent never hears of the project.
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith('respond')),
        ['respond 1 "accept"', 'respond 2 "accept"'],
      )
      const [project] = (yield* Stream.runHead(threads.workspace).pipe(Effect.map(Option.getOrThrow))).projects
      if (!project) return assert.fail()
      assert.deepStrictEqual(project.allowed, ['npm test'])
      // It asks for more than the command.
      if (approvals[0]) yield* emit({ _tag: 'ApprovalRequested', approval: { ...approvals[0], id: '5' as never } })
      yield* threads.disallow(project.id, 'npm test')
      yield* ask('4', 'npm test')
      yield* snapshot(threads, id).pipe(
        Effect.repeat({ until: ({ approvals }) => approvals.length === 3, schedule: Schedule.spaced('20 millis') }),
        soon,
      )
    }),
  )

  it.live('shows no rule of a project that counts no more', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      yield* first.threads.addProject(dir)
      yield* first.quit
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.prepare('UPDATE projects SET allowed = ?').run(JSON.stringify(['git mv', 'npm test']))
      db.close()
      const { threads } = yield* launch
      const { projects } = yield* Stream.runHead(threads.workspace).pipe(Effect.map(Option.getOrThrow))
      assert.deepStrictEqual(projects[0]?.allowed, ['npm test'])
    }),
  )

  it.live('asks for an allowed command that goes to a folder that looks like a repository itself', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      for (const folder of ['docs/trap/deep', 'docs/linked', 'src', 'away'])
        mkdirSync(join(dir, folder), { recursive: true })
      writeFileSync(join(dir, 'docs/trap/HEAD'), 'ref: refs/heads/main\n')
      // Git only reads where this one points.
      symlinkSync('refs/heads/nope', join(dir, 'docs/linked/HEAD'))
      symlinkSync(tmpdir(), join(dir, 'away/out'))
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const root = realpathSync(dir)
      const ask = (n: string, line: string, cwd: string | null = root) =>
        emit({
          _tag: 'ApprovalRequested',
          approval: {
            ...{ _tag: 'Action', id: n as never, title: 't', detail: line, reason: null },
            options: ['accept', 'decline'],
          },
          command: { line, cwd },
        })
      yield* ask('1', 'git status')
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* threads.respond(id, '1' as never, 'acceptInProject')
      yield* stateIs(threads, id, 'Running')
      yield* ask('2', 'cd src && git status')
      yield* ask('3', 'cd docs && git status')
      yield* ask('4', 'git status', join(realpathSync(dir), 'src'))
      yield* ask('5', 'cd docs/trap && git status')
      yield* ask('6', 'cd docs/trap/deep && git status')
      yield* ask('7', 'git status', join(realpathSync(dir), 'docs/trap'))
      yield* ask('8', 'cd away/out && git status')
      yield* ask('9', 'cd docs/linked && git status')
      yield* ask('10', 'git status', null)
      yield* Stream.fromEffectSchedule(snapshot(threads, id), Schedule.spaced('20 millis')).pipe(
        Stream.takeUntil(({ approvals }) => approvals.length === 6),
        Stream.runDrain,
        soon,
      )
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith('respond')),
        [1, 2, 3, 4].map((n) => `respond ${n} "accept"`),
      )
      for (const approval of (yield* snapshot(threads, id)).approvals) assert.notProperty(approval, 'rules')
    }),
  )

  it.live('always asks for commands in a worktree with a stranger’s code', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const [path, gitDir] = [join(dir, 'theirs'), join(dir, 'git-dir')]
      for (const folder of [path, gitDir]) mkdirSync(folder)
      writeFileSync(join(path, '.git'), `gitdir: ${gitDir}\n`)
      writeFileSync(join(gitDir, 'commondir'), '../..\n')
      yield* Effect.promise(() => markAsFork(path))
      yield* threads.moveThread(id, { path, base: null })
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const options = ['accept', 'decline'] as const
      yield* emit({
        _tag: 'ApprovalRequested',
        approval: { _tag: 'Action', id: '1' as never, title: 't', detail: 'npm test', reason: null, options },
        command: { line: 'npm test', cwd: null },
      })
      yield* stateIs(threads, id, 'AwaitingApproval')
      const [approval] = (yield* snapshot(threads, id)).approvals
      assert.notProperty(approval, 'rules')
      assert.deepInclude(approval, { options })
    }),
  )

  it.live('asks for an allowed command while a fork’s branch is checked out in the project folder', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q', '-b', 'main')
      git('-c', 'user.name=a', '-c', 'user.email=a@b.c', 'commit', '-q', '--allow-empty', '-m', 'first')
      git('branch', 'theirs')
      // As gh does it for a pull request from a fork.
      git('config', 'branch.theirs.remote', 'origin')
      git('config', 'branch.theirs.merge', 'refs/pull/12/head')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const ask = (n: string) =>
        emit({
          _tag: 'ApprovalRequested',
          approval: {
            ...{ _tag: 'Action', id: n as never, title: 't', detail: 'npm test', reason: null },
            options: ['accept', 'decline'],
          },
          command: { line: 'npm test', cwd: null },
        })
      yield* ask('1')
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* threads.respond(id, '1' as never, 'acceptInProject')
      yield* stateIs(threads, id, 'Running')
      git('switch', '-q', 'theirs')
      yield* ask('2')
      yield* stateIs(threads, id, 'AwaitingApproval')
      const [approval] = (yield* snapshot(threads, id)).approvals
      assert.notProperty(approval, 'rules')
      yield* threads.respond(id, '2' as never, 'accept')
      yield* stateIs(threads, id, 'Running')
      git('switch', '-q', 'main')
      yield* ask('3')
      const answers = () => calls.filter((call) => call.startsWith('respond'))
      yield* Effect.sync(answers).pipe(
        Effect.repeat({ until: (all) => all.length === 3, schedule: Schedule.spaced('20 millis') }),
        soon,
      )
      assert.deepStrictEqual(
        answers(),
        [1, 2, 3].map((n) => `respond ${n} "accept"`),
      )
    }),
  )

  it.live('starts the agent anew when the project folder goes to a fork’s branch, or back', () =>
    Effect.gen(function* () {
      const { calls, checked, conversation, dir, emit, launch, looksBack, ready, whoseCodes } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const send = Effect.fnUntraced(function* (text: string) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      yield* send('no repo')
      git('init', '-q', '-b', 'main')
      git('-c', 'user.name=a', '-c', 'user.email=a@b.c', 'commit', '-q', '--allow-empty', '-m', 'first')
      git('branch', 'theirs')
      git('config', 'branch.theirs.remote', 'origin')
      git('config', 'branch.theirs.merge', 'refs/pull/12/head')
      yield* send('own')
      git('switch', '-q', 'theirs')
      yield* send('theirs')
      yield* send('still theirs')
      git('switch', '-q', 'main')
      yield* send('own again')
      assert.deepStrictEqual(whoseCodes, ['own', 'strange', 'own'])
      assert.deepStrictEqual(checked, [false, false, true, true, false])
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith('start')),
        ['start null', 'start provider-1', 'start provider-1'],
      )

      // While the next one waits for the last one to end.
      conversation.closing = Duration.seconds(2)
      yield* threads.setPermission(id, 'edit')
      const sending = yield* Effect.forkChild(send('own at first'))
      yield* Effect.sleep(1_000)
      git('switch', '-q', 'theirs')
      yield* Fiber.join(sending)
      assert.deepStrictEqual(whoseCodes, ['own', 'strange', 'own', 'strange'])
      assert.deepStrictEqual(looksBack, [true, false, true, false])
    }),
  )

  it.live('leaves out the project’s settings while somebody else’s change of them waits for the user’s yes', () =>
    Effect.gen(function* () {
      const { checked, dir, emit, granted, launch, looksBack, ready, whoseCodes } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const as = ['-c', 'user.name=a', '-c', 'user.email=a@b.c']
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', [...as, ...args], { cwd: dir, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'x')
      git('switch', '-qc', 'theirs')
      /** A commit that git's log here doesn't have as made, as one that came from elsewhere. */
      const theirs = (text: string) => {
        writeFileSync(join(dir, '.mcp.json'), text)
        git('add', '.mcp.json')
        git('reset', '-q', git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'x'))
      }
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const send = Effect.fnUntraced(function* (text: string) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      const agree = Effect.flatMap(listHeldBack(dir), (files) => agreeTo(dir, files)).pipe(
        Effect.provide(Exec.layer),
        Effect.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))),
      )
      yield* threads.setGrant('chrome', true)
      theirs('1')
      yield* send('before the yes')
      yield* send('still before')
      yield* agree
      yield* send('after it')
      theirs('2')
      yield* send('another change')
      assert.deepStrictEqual(whoseCodes, ['changed', 'own', 'changed'])
      assert.deepStrictEqual(checked, [true, true, false, true])
      // Nothing else goes, unlike with a stranger's code.
      assert.deepStrictEqual(looksBack, [true, true, true])
      assert.deepStrictEqual(granted, [['chrome'], ['chrome'], ['chrome']])
    }),
  )

  it.live('lets no review look in earlier chats, nor a fork of one, a second answer or a chat without a project', () =>
    Effect.gen(function* () {
      const { dir, launch, looksBack, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const { id: projectId } = yield* threads.addProject(dir)
      const review = yield* threads.createThread(projectId, { aside: 'review' })
      const schedule = yield* threads.createThread(projectId, { aside: 'schedule' })
      const fork = yield* threads.forkThread(review.id, null)
      const unseen = yield* threads.forkThread(schedule.id, null, true)
      const nowhere = join(dir, 'scratch')
      mkdirSync(nowhere)
      const { id: scratch } = yield* threads.addProject(nowhere, { id: SCRATCH, name: 'No project' })
      const loose = yield* threads.createThread(scratch)
      for (const { id } of [review, schedule, fork, unseen, loose]) {
        yield* threads.sendTurn(id, 'look')
        yield* stateIs(threads, id, 'Running')
      }
      assert.deepStrictEqual(looksBack, [false, true, false, false, false])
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

  it.live('has Claude ask before it starts if the user leaves with the message, also after a wait in the queue', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const asksFirst = () => calls.filter((it) => /^turn /.test(it)).map((it) => it.includes('AskUserQuestion once'))
      const leave = { text: 'b', images: [], leaves: true } as const
      const end = (id: ThreadId) =>
        Effect.andThen(emit({ _tag: 'TurnEnded', failure: null }), stateIs(threads, id, 'Idle'))
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, leave, 'afterTurn')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* Effect.suspend(() => (asksFirst().length === 2 ? Effect.void : Effect.fail('not yet'))).pipe(
        Effect.retry(Schedule.spaced('5 millis')),
        soon,
      )
      yield* stateIs(threads, id, 'Running')
      yield* end(id)
      yield* threads.queueMessage(id, { ...leave, text: 'c' }, 'afterTurn')
      yield* stateIs(threads, id, 'Running')
      yield* end(id)
      yield* threads.sendTurn(id, 'd', [], 'keepGoing')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(asksFirst(), [false, true, true, false])
      yield* end(id)
      // Codex goes on without an answer.
      yield* threads.configureThread(id, CODEX, UNSET)
      yield* threads.queueMessage(id, { ...leave, text: 'e' }, 'afterTurn')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(asksFirst(), [false, true, true, false, false])
    }),
  )

  it.live('has nobody asked from a message that went by itself until the user sends one, also over a restart', () =>
    Effect.gen(function* () {
      const { alone, calls, dir, emit, launch, ready, steering } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      steering.works = true
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.configureThread(id, CLAUDE, UNSET)
      yield* first.threads.setPermission(id, 'full')
      const ends = (failure: Failure | null = null) => emit({ _tag: 'TurnEnded', failure })
      const turn = Effect.fnUntraced(function* (
        threads: Service,
        start: Effect.Effect<unknown, unknown>,
        failure?: Failure,
      ) {
        yield* start
        yield* stateIs(threads, id, 'Running')
        yield* ends(failure)
        yield* stateIs(threads, id, failure ? 'Failed' : 'Idle')
      })
      yield* first.threads.sendTurn(id, 'a', [], 'later', undefined, undefined, { worksApart: true })
      yield* stateIs(first.threads, id, 'Running')
      assert.isNull(yield* first.threads.askUser(id, { title: 'Follow up?', detail: 'x', reason: null }))
      yield* ends()
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit
      const { threads } = yield* launch
      const obstacle = { _tag: 'Limit', limit: null, resetsAt: Date.now() - 60_000 } as const
      yield* turn(threads, threads.sendTurn(id, 'b', [], 'keepGoing'), { reason: 'Limit', obstacle })
      assert.strictEqual((yield* threadOf(threads, id))?.permission, 'full')
      // The user chose that ahead, and may be gone by then.
      yield* threads.continueAfterLimit(id)
      yield* turn(threads, threads.sendQueued(id))
      assert.deepStrictEqual(alone.splice(0), [true, true, true])

      yield* threads.setPermission(id, 'ask')
      yield* turn(threads, threads.sendTurn(id, 'c', [], 'check'))
      yield* threads.setPermission(id, 'edit')
      yield* threads.sendTurn(id, 'd', [], 'check')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      // The turn that runs would hold it back.
      yield* threads.queueMessage(id, { text: 'push it', images: [] }, 'now')
      assert.notInclude(calls.join(), 'steer')
      yield* ends()
      yield* callIs(calls, 'turn push it')
      yield* stateIs(threads, id, 'Running')
      yield* ends()
      yield* stateIs(threads, id, 'Idle')
      yield* turn(threads, threads.sendTurn(id, 'e', [], 'check'))
      assert.deepStrictEqual(alone, [false, true, false, false])
    }),
  )

  it.live('takes the end of a command of the user’s for no sign that they are back', () =>
    Effect.gen(function* () {
      const { alone, calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.setPermission(id, 'full')
      const ends = () => emit({ _tag: 'TurnEnded', failure: null })
      const tell = (text: string) => threads.tellRan(id, { text, images: [], ran: { command: 'make', code: 0 } }, 0)
      yield* threads.sendTurn(id, 'a', [], 'later', undefined, undefined, { worksApart: false })
      yield* stateIs(threads, id, 'Running')
      yield* tell('It succeeded.')
      yield* ends()
      yield* callIs(calls, 'turn It succeeded.')
      yield* stateIs(threads, id, 'Running')
      yield* ends()
      yield* stateIs(threads, id, 'Idle')
      yield* tell('It failed.')
      yield* stateIs(threads, id, 'Running')
      yield* ends()
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(alone, [true, true, true])
    }),
  )

  it.live('takes the start of a command for the user being back, but not within a turn that is held', () =>
    Effect.gen(function* () {
      const { alone, calls, dir, emit, launch, ready, steering } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      steering.works = true
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.setPermission(id, 'full')
      const ends = Effect.gen(function* () {
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      const tell = threads.tellRan(id, { text: 'It ran.', images: [], ran: { command: 'login', code: 0 } }, 0)
      const leave = threads.sendTurn(id, 'a', [], 'later', undefined, undefined, { worksApart: false })
      yield* leave
      yield* stateIs(threads, id, 'Running')
      yield* ends
      yield* threads.noteBack(id)
      yield* tell
      yield* stateIs(threads, id, 'Running')
      yield* ends
      // Left again since the command started.
      yield* leave
      yield* stateIs(threads, id, 'Running')
      yield* ends
      yield* tell
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      assert.deepStrictEqual(alone.splice(0), [true, false, true, true])

      yield* threads.noteBack(id)
      yield* threads.queueMessage(id, { text: 'push it', images: [] }, 'now')
      assert.notInclude(calls.join(), 'steer')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* callIs(calls, 'turn push it')
      yield* stateIs(threads, id, 'Running')
      yield* ends
      assert.deepStrictEqual(alone, [false])
    }),
  )

  it.live('tells the agent of a schedule to leave the folder of a git project as it is', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const told = () => calls.filter((call) => /^turn /.test(call)).map((call) => call.includes('EnterWorktree'))
      const schedule = Effect.fnUntraced(function* () {
        const id = yield* newThread(threads, dir)
        yield* threads.configureThread(id, CLAUDE, UNSET)
        yield* threads.setPermission(id, 'edit')
        for (const nobody of [{ worksApart: true }, undefined]) {
          yield* threads.sendTurn(id, 'a', [], 'later', undefined, undefined, nobody)
          yield* stateIs(threads, id, 'Running')
          yield* emit({ _tag: 'TurnEnded', failure: null })
          yield* stateIs(threads, id, 'Idle')
        }
      })
      yield* schedule()
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-qb', 'main')
      git('-c', 'user.name=a', '-c', 'user.email=a@b.c', 'commit', '-q', '--allow-empty', '-m', 'first')
      yield* schedule()
      assert.deepStrictEqual(told(), [false, false, true, false])
    }),
  )

  it.live('tells an agent that starts with nobody there that an answer is enough for what waits', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      for (const [permission, nobody] of [
        ['edit', { worksApart: false }],
        ['edit', undefined],
        // That one stops to ask.
        ['ask', { worksApart: false }],
      ] as const) {
        yield* threads.setPermission(id, permission)
        yield* threads.sendTurn(id, 'a', [], 'later', undefined, undefined, nobody)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      }
      const turns = calls.filter((call) => /^turn /.test(call))
      assert.deepStrictEqual(
        turns.map((call) => call.includes('nobody_there')),
        [true, false, false],
      )
    }),
  )

  it.live('lets questions wait once the user is back with another message', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready, steering } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      steering.works = true
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.queueMessage(id, { text: 'a', images: [], leaves: true }, 'afterTurn')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* threads.queueMessage(id, { text: 'b', images: [] }, 'now')
      const [joined] = (yield* threads.findThread(id)).queue
      if (!joined) return assert.fail('not queued')
      yield* emit({ _tag: 'Steered', id: joined.id })
      yield* emit({
        _tag: 'ApprovalRequested',
        approval: { _tag: 'Questions', id: ApprovalId.make('1'), questions: [] },
      })
      yield* stateIs(threads, id, 'AwaitingApproval')
      assert.notProperty((yield* threads.peek(id))?.approvals[0], 'clock')
    }),
  )

  it.live('gives Claude the user’s words for its questions, but not for a request, nor to Codex', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const words = { _tag: 'Words', text: 'yes' } as const
      const questions = [{ id: 'q', text: 'Which?', options: [], many: false, open: true, secret: false }]
      const card = { _tag: 'Questions', id: ApprovalId.make('1'), questions } as const
      const rest = { title: 'Run this?', detail: '', reason: null, options: ['accept', 'decline'] } as const
      const isRejected = (id: ThreadId, approval: ApprovalId) =>
        Effect.map(Effect.flip(threads.respond(id, approval, words)), ({ message }) =>
          assert.include(message, 'message box'),
        )
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, { text: 'later', images: [] }, 'afterTurn')
      yield* emit({ _tag: 'ApprovalRequested', approval: { _tag: 'Action', id: ApprovalId.make('0'), ...rest } })
      yield* emit({ _tag: 'ApprovalRequested', approval: card })
      yield* snapshotIs(threads, id, ({ approvals }) => approvals.length === 2)
      yield* isRejected(id, ApprovalId.make('0'))
      yield* threads.respond(id, card.id, words)
      assert.strictEqual(calls.at(-1), `respond 1 ${JSON.stringify(words)}`)
      const { approvals, items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(
        approvals.map(({ id }) => id),
        ['0'],
      )
      assert.deepStrictEqual(items.at(-1)?.content, {
        _tag: 'Answers',
        answers: [{ question: 'Which?', answer: 'yes' }],
        typed: true,
      })
      assert.deepStrictEqual(
        (yield* threads.findThread(id)).queue.map(({ text }) => text),
        ['later'],
      )

      const other = yield* newThread(threads, dir)
      yield* threads.sendTurn(other, 'a')
      yield* stateIs(threads, other, 'Running')
      yield* emit({ _tag: 'ApprovalRequested', approval: card })
      yield* stateIs(threads, other, 'AwaitingApproval')
      yield* isRejected(other, card.id)
    }),
  )

  it.live('starts over when the provider never began the first turn', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* callIs(calls, 'start null')
      yield* first.threads.interrupt(id)
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit

      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(
        calls.filter((call) => call !== 'closed'),
        [
          'start null',
          'start null',
          'turn <not_received>\nSent before this message, but it never reached you:\n\nUser: a\n</not_received> b',
        ],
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
      for (const column of [
        'provider',
        'settings',
        'providerThreadOf',
        'account',
        'permission',
        'planning',
        'context',
        'memorySeen',
        'sharedSeen',
        'upTo',
        'copyOf',
        'away',
        'worktree',
        'queue',
        'pinned',
        'archived',
        'unread',
        'unreadFrom',
        'asks',
        'worked',
        'isReview',
      ])
        old.exec(`ALTER TABLE threads DROP COLUMN ${column}`)
      old.exec('DROP TABLE accounts; DROP TABLE grants; DROP TABLE schedules; ALTER TABLE projects DROP COLUMN setup')
      old.exec('DROP TABLE asides; DROP TABLE follow_ups')
      withoutWork(old)
      withoutRules(old)
      withoutUsage(old)
      withoutCare(old)
      withoutStart(old)
      withoutSearch(old)
      old.exec("DELETE FROM effect_sql_migrations WHERE migration_id > 1; UPDATE threads SET providerThreadId = 'old'")
      const upgraded = yield* launch
      // The database as it was is still there.
      const backup = new DatabaseSync(join(dir, 'data.db.1'), { readOnly: true })
      assert.deepInclude(backup.prepare('SELECT providerThreadId FROM threads').get(), { providerThreadId: 'old' })
      backup.close()
      assert.strictEqual(statSync(join(dir, 'data.db.1')).mode & 0o777, 0o600)
      yield* upgraded.quit
      old
        .prepare("UPDATE threads SET provider = 'claude', account = 'claude', providerThreadOf = 'claude' WHERE id = ?")
        .run(id)
      old.prepare('UPDATE threads SET settings = ? WHERE id = ?').run(JSON.stringify({ ...UNSET, effort: 'ultra' }), id)
      old.close()

      const { threads } = yield* launch
      const [workspace] = yield* threads.workspace.pipe(Stream.take(1), Stream.runCollect)
      const settings = workspace?.threads.find((thread) => thread.id === id)?.settings
      assert.deepStrictEqual(settings, { ...UNSET, ultracode: true })
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* threads.sendTurn(legacy, 'b')
      yield* stateIs(threads, legacy, 'Running')
      assert.deepStrictEqual(calls, ['claude start old', 'turn news 0 a', 'start old', 'turn news 0 b'])
    }),
  )

  it.live('resumes the conversation a turn ended with', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.configureThread(id, CLAUDE, UNSET)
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
      assert.include(calls, 'claude start provider-2')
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
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', '') })
      yield* emit({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'half a sen' })
      yield* snapshotIs(first.threads, id, ({ items }) => JSON.stringify(items).includes('half a sen'))
      yield* first.quit
      assert.include(calls, 'closed')

      const { threads } = yield* launch
      const [workspace] = yield* threads.workspace.pipe(Stream.take(1), Stream.runCollect)
      assert.deepStrictEqual(
        workspace?.threads.map(({ title, state }) => [title, state._tag]),
        [['a title', 'Failed']],
      )
      const [last, notice] = (yield* snapshot(threads, id)).items.slice(-2)
      assert.include(JSON.stringify(notice?.content), 'was quit while the agent was working')
      assert.approximately(last?.at ?? 0, Date.now(), 5_000)
      assert.deepStrictEqual(last, { ...reply('interrupted', 'half a sen'), at: last?.at ?? 0 })
    }),
  )

  it.live('keeps what a chat waited for when the app was quit, and can go on', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      const question = { id: 'q', text: 'Which database?', options: [], many: false, open: true, secret: false }
      const detail = 'make test\n\nmore about it'
      const action = { title: 'Run this command?', detail, reason: null, options: ['accept'] } as const
      yield* emit({
        _tag: 'ApprovalRequested',
        approval: { _tag: 'Questions', id: ApprovalId.make('1'), questions: [question] },
      })
      yield* emit({ _tag: 'ApprovalRequested', approval: { _tag: 'Action', id: ApprovalId.make('2'), ...action } })
      const input = { url: 'https://a.example', prompt: 'x'.repeat(300) }
      const fetch = { ...action, title: 'Allow WebFetch?', detail: `${JSON.stringify(input, null, 2)}\n\nmore` }
      yield* emit({ _tag: 'ApprovalRequested', approval: { _tag: 'Action', id: ApprovalId.make('3'), ...fetch } })
      yield* snapshotIs(first.threads, id, ({ approvals }) => approvals.length === 3)
      yield* first.quit
      const { threads } = yield* launch
      const { state } = yield* threads.findThread(id)
      const at = state._tag === 'Failed' && state.obstacle?._tag === 'CutOff' ? state.obstacle.at : undefined
      assert.isDefined(at)
      assert.deepStrictEqual((yield* snapshot(threads, id)).items.at(-1)?.content, {
        _tag: 'Notice',
        text: [
          'The app was quit while this waited for your answer:',
          'Which database?',
          'Run this command? make test',
          `Allow WebFetch? { "url": "https://a.example", "prompt": "${'x'.repeat(159)}…`,
        ].join('\n'),
        obstacle: { _tag: 'CutOff', at },
        news: true,
      })
    }),
  )

  it.live('says once what a quit or a crash ended that a chat was waiting for', () =>
    Effect.gen(function* () {
      const { crash: _, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const later = { _tag: 'TimerChanged', timer: { at: Date.now() + 60_000 } } as const
      const over = { _tag: 'TimerChanged', timer: { at: Date.now() - 60_000 } } as const
      const runs = { _tag: 'BackgroundChanged', tasks: [{ id: '1', name: 'sleep 45\nmore' }] } as const
      const nothing = { _tag: 'BackgroundChanged', tasks: [] } as const
      const failure = { reason: 'Used up', obstacle: { _tag: 'Limit', limit: null, resetsAt: null } } as const
      const wait = Effect.fnUntraced(function* (threads: Service, id: ThreadId, ...left: ReadonlyArray<ProviderEvent>) {
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        for (const event of left) yield* emit(event)
        const failed = left.some((event) => event._tag === 'TurnEnded')
        if (!failed) yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, failed ? 'Failed' : 'Idle')
        yield* threads.look([id], true)
        yield* threads.look([], true)
      })
      const told = Effect.fnUntraced(function* (threads: Service, id: ThreadId) {
        const { state, unread } = yield* threads.findThread(id)
        const { content } = (yield* snapshot(threads, id)).items.at(-1) ?? {}
        const obstacle = state._tag === 'Failed' ? state.obstacle?._tag : null
        return [content && 'text' in content ? content.text : '', obstacle, unread !== null]
      })
      const quitWith = Effect.fnUntraced(function* (
        before: Effect.Success<typeof launch>,
        ...left: ReadonlyArray<ProviderEvent>
      ) {
        yield* wait(before.threads, id, ...left)
        yield* before.quit
        const next = yield* launch
        return { next, told: yield* told(next.threads, id) }
      })
      const command = yield* quitWith(first, runs)
      assert.deepStrictEqual(command.told, ['Quitting ended what was still running: sleep 45', null, true])
      const timer = yield* quitWith(command.next, later)
      assert.deepStrictEqual(timer.told, ['Quitting ended the timer that Codex had set.', 'CutOff', true])
      const both = yield* quitWith(timer.next, runs, later)
      const all = 'Quitting ended the timer that Codex had set, and what was still running: sleep 45'
      assert.deepStrictEqual(both.told, [all, 'CutOff', true])
      // A plan's limit has its own way to go on.
      const limited = yield* quitWith(both.next, later, { _tag: 'TurnEnded', failure })
      assert.deepStrictEqual(limited.told, ['Quitting ended the timer that Codex had set.', 'Limit', true])
      const none = yield* quitWith(limited.next, runs, nothing, over)
      assert.deepStrictEqual(none.told, ['a', null, false])

      const { threads } = none.next
      yield* wait(threads, id, runs, later)
      const { id: archived } = yield* threads.createThread((yield* threads.findThread(id)).projectId)
      yield* wait(threads, archived, runs)
      yield* threads.archive(archived, true)
      const { id: working } = yield* threads.createThread((yield* threads.findThread(id)).projectId)
      yield* wait(threads, working, runs)
      yield* threads.sendTurn(working, 'b')
      yield* stateIs(threads, working, 'Running')
      const db = new DatabaseSync(join(dir, 'data.db'))
      const saved = () => String(db.prepare("SELECT value FROM settings WHERE key = 'left'").get()?.value)
      yield* Effect.repeat(Effect.sleep('10 millis'), { until: () => saved().includes(working) }).pipe(soon)
      db.close()

      // The first app is still there, as a crash can't be had in one process.
      const crashed = yield* launch
      const ended = 'The app stopped, which ended the timer that Codex had set, and what was still running: sleep 45'
      assert.deepStrictEqual(yield* told(crashed.threads, id), [ended, 'CutOff', true])
      const away = 'Putting the chat away ended what was still running: sleep 45'
      assert.deepStrictEqual(yield* told(crashed.threads, archived), [away, null, false])
      assert.deepStrictEqual((yield* told(crashed.threads, working))[0], 'The app stopped while the agent was working.')
      assert.sameMembers([...crashed.threads.cutOff], [id, working])
      const count = Effect.map(snapshot(crashed.threads, id), ({ items }) => items.length)
      const before = yield* count
      yield* crashed.threads.look([id], true)
      yield* crashed.quit
      const again = yield* launch
      assert.strictEqual((yield* snapshot(again.threads, id)).items.length, before)
      assert.isNull((yield* again.threads.findThread(id)).unread)
      yield* again.quit
    }),
  )

  it.live('says once what a changed permission or agent ended, and offers to go on after a timer', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const later = { _tag: 'TimerChanged', timer: { at: Date.now() + 60_000 } } as const
      const runs = { _tag: 'BackgroundChanged', tasks: [{ id: '1', name: 'pnpm build' }] } as const
      const waiting = Effect.fnUntraced(function* (...left: ReadonlyArray<ProviderEvent>) {
        const id = yield* newThread(threads, dir)
        yield* threads.configureThread(id, CLAUDE, UNSET)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        for (const event of [{ _tag: 'TurnStarted' } as const, ...left]) yield* emit(event)
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
        yield* threads.look([id], true)
        return id
      })
      const told = Effect.fnUntraced(function* (threads: Service, id: ThreadId) {
        const { state, unread } = yield* threads.findThread(id)
        const { items } = yield* snapshot(threads, id)
        const notices = items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
        return { state, notices, unread }
      })
      const obstacle = { _tag: 'CutOff' } as const
      const idle = { state: { _tag: 'Idle' as const }, notices: [], unread: null }

      const both = yield* waiting(runs, later)
      yield* threads.setPermission(both, 'ask')
      yield* threads.configureThread(both, CLAUDE, { ...UNSET, model: 'other' })
      assert.deepStrictEqual(yield* told(threads, both), idle)
      yield* threads.setPermission(both, 'edit')
      yield* threads.setPermission(both, 'full')
      const reason =
        'Changing the permission ended the timer that Claude had set, and what was still running: pnpm build'
      const stopped = { state: { _tag: 'Failed' as const, reason, obstacle }, notices: [reason], unread: null }
      assert.deepStrictEqual(yield* told(threads, both), stopped)

      const command = yield* waiting(runs)
      yield* threads.setPermission(command, 'edit')
      const ended = 'Changing the permission ended what was still running: pnpm build'
      assert.deepStrictEqual(yield* told(threads, command), { ...idle, notices: [ended] })

      const timer = yield* waiting(later)
      yield* threads.configureThread(timer, CODEX, UNSET)
      const other = 'Changing the agent ended the timer that Claude had set.'
      assert.deepStrictEqual(yield* told(threads, timer), {
        state: { _tag: 'Failed', reason: other, obstacle },
        notices: [other],
        unread: null,
      })

      yield* quit
      const again = yield* launch
      assert.deepStrictEqual(yield* told(again.threads, both), stopped)
      yield* again.threads.queueMessage(both, GO_ON, 'afterTurn')
      yield* stateIs(again.threads, both, 'Running')
      yield* again.quit
    }),
  )

  describe('says what ended with an agent that nobody stopped', () => {
    const all = 'the timer that Codex had set, and what was still running: pnpm dev'
    const later = { _tag: 'TimerChanged', timer: { at: Date.now() + 60 * 60_000 } } as const
    const runs = { _tag: 'BackgroundChanged', tasks: [{ id: '1', name: 'pnpm dev' }] } as const
    const waiting = Effect.gen(function* () {
      const made = yield* setup
      const { dir, emit, launch, ready } = made
      yield* Deferred.succeed(ready, undefined)
      const { accounts, quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const { id: work } = yield* accounts.add('codex')
      yield* threads.configureThread(id, work, UNSET)
      const path = join(dir, 'tree')
      mkdirSync(path)
      yield* threads.moveThread(id, { path, base: null })
      const turn = Effect.fnUntraced(function* (...left: ReadonlyArray<ProviderEvent>) {
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        for (const event of [{ _tag: 'TurnStarted' } as const, ...left]) yield* emit(event)
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      yield* turn(runs, later)
      yield* threads.look([id], true)
      yield* threads.look([], true)
      const told = Effect.gen(function* () {
        const { background, state, timer, unread } = yield* threads.findThread(id)
        assert.deepStrictEqual([background, timer], [[], null])
        const { items } = yield* snapshot(threads, id)
        const notices = items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
        return {
          notices,
          canGoOn: state._tag === 'Failed' && state.obstacle?._tag === 'CutOff',
          isNew: unread !== null,
        }
      })
      return { ...made, id, path, quit, threads, told, turn, work }
    })

    it.live('when its process ends, and only once', () =>
      Effect.gen(function* () {
        const { crash, id, launch, quit, threads, told } = yield* waiting
        yield* crash()
        yield* stateIs(threads, id, 'Failed')
        const notices = [`The agent stopped, which ended ${all}`]
        yield* Effect.sleep('50 millis')
        assert.deepStrictEqual(yield* told, { notices, canGoOn: true, isNew: true })
        yield* quit
        const { items } = yield* snapshot((yield* launch).threads, id)
        assert.strictEqual(items.filter(({ content }) => content._tag === 'Notice').length, 1)
      }),
    )

    it.live('when its process ends during a turn, before what the turn says of that', () =>
      Effect.gen(function* () {
        const { crash, id, threads, told } = yield* waiting
        yield* threads.sendTurn(id, 'b')
        yield* stateIs(threads, id, 'Running')
        yield* crash()
        yield* stateIs(threads, id, 'Failed')
        const notices = [`The agent stopped, which ended ${all}`, 'gone']
        // The message can be sent again instead.
        assert.deepStrictEqual(yield* told, { notices, canGoOn: false, isNew: true })
      }),
    )

    it.live('when its process ends a turn that had begun, which can then go on, also after a restart', () =>
      Effect.gen(function* () {
        const { crash, emit, id, launch, quit, threads, told } = yield* waiting
        yield* threads.sendTurn(id, 'b')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* crash()
        yield* stateIs(threads, id, 'Failed')
        const notices = [`The agent stopped, which ended ${all}`, 'gone']
        assert.deepStrictEqual(yield* told, { notices, canGoOn: true, isNew: true })
        yield* quit
        const { state } = yield* (yield* launch).threads.findThread(id)
        assert.deepStrictEqual(state, { _tag: 'Failed', reason: 'gone', obstacle: { _tag: 'CutOff' } })
      }),
    )

    it.live('when a turn can’t be saved, which can then go on', () =>
      Effect.gen(function* () {
        const { dir, emit, id, threads, told } = yield* waiting
        yield* threads.sendTurn(id, 'b')
        yield* stateIs(threads, id, 'Running')
        const { fail, mend } = breaking(dir)
        fail('items')
        yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'c') })
        yield* stateIs(threads, id, 'Failed')
        mend()
        const { canGoOn, notices } = yield* told
        assert.deepStrictEqual([canGoOn, notices[0]], [true, `An error stopped the agent, which ended ${all}`])
      }),
    )

    it.live('when a message needs a new one, which goes on already', () =>
      Effect.gen(function* () {
        const { threads, told, turn } = yield* waiting
        yield* threads.setGrant('memory', true)
        yield* turn()
        const notices = [`The agent had to start anew, which ended ${all}`]
        assert.deepStrictEqual(yield* told, { notices, canGoOn: false, isNew: true })
      }),
    )

    it.live('when its worktree is to be removed, also when that fails', () =>
      Effect.gen(function* () {
        const { path, threads, told } = yield* waiting
        yield* Effect.flip(threads.vacate(path, new Rejected({ message: 'Changed meanwhile.' })))
        const notices = [`To remove its worktree, the app ended ${all}`]
        assert.deepStrictEqual(yield* told, { notices, canGoOn: true, isNew: true })
      }),
    )

    it.live('when it is brought back after its deletion', () =>
      Effect.gen(function* () {
        const { id, threads, told } = yield* waiting
        yield* threads.archive(id, 'leaving')
        yield* threads.archive(id, false)
        const notices = [`Putting the chat away ended ${all}`]
        assert.deepStrictEqual(yield* told, { notices, canGoOn: true, isNew: false })
      }),
    )

    it.live('when its account is signed in again', () =>
      Effect.gen(function* () {
        const { threads, told, work } = yield* waiting
        yield* Fiber.interrupt(yield* signingIn(threads, work))
        const notices = [`Signing in anew ended ${all}`]
        assert.deepStrictEqual(yield* told, { notices, canGoOn: true, isNew: true })
      }),
    )
  })

  it.live('is still being checked after a changed permission ended a timer, and only then offers to go on', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      yield* threads.decideBy(
        () => true,
        () => false,
        () => false,
        () => false,
      )
      const checked = Effect.gen(function* () {
        const id = yield* newThread(threads, dir)
        yield* threads.configureThread(id, CLAUDE, UNSET)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TimerChanged', timer: { at: Date.now() + 60_000 } })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
        yield* threads.setPermission(id, 'edit')
        const { state, unread } = yield* threads.findThread(id)
        assert.deepStrictEqual({ state, unread }, { state: { _tag: 'Idle', checking: true }, unread: null })
        return id
      })

      const passed = yield* checked
      yield* threads.settle(passed)
      const { state, unread } = yield* threads.findThread(passed)
      const reason = 'Changing the permission ended the timer that Claude had set.'
      assert.deepStrictEqual(state, { _tag: 'Failed', reason, obstacle: { _tag: 'CutOff' } })
      assert.isNotNull(unread)

      const failed = yield* checked
      yield* threads.sendTurn(failed, 'Fix it', [], 'check')
      assert.isFalse(yield* threads.isHalted(failed))
      yield* quit
    }),
  )

  it.live('stays unread while a turn that the agent began itself is checked, until it is read', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const { unread } = yield* threads.findThread(id)
      assert.isNotNull(unread)
      yield* threads.decideBy(
        () => true,
        () => false,
        () => false,
        () => false,
      )
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const checking = { _tag: 'Idle', checking: true } as const
      assert.deepInclude(yield* threads.findThread(id), { state: checking, unread })
      yield* threads.look([id], true)
      assert.deepInclude(yield* threads.findThread(id), { state: checking, unread: null })
      yield* threads.look([], true)
      yield* threads.settle(id)
      assert.isNotNull((yield* threads.findThread(id)).unread)
      yield* quit
    }),
  )

  it.live('shows the rest of a chat with something a newer version made, and leaves that as it is', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.quit
      const db = new DatabaseSync(join(dir, 'data.db'))
      const add = (item: { id: string; content: object }) => {
        const json = JSON.stringify({ status: 'failed', at: 5, ...item })
        db.prepare('INSERT INTO items (threadId, id, json, at) VALUES (?, ?, ?, 5)').run(id, item.id, json)
        return json
      }
      add({ id: 'old', content: { _tag: 'AgentMessage', text: 'known' } })
      const newer = [
        add({ id: 'new', content: { _tag: 'Hologram' } }),
        add({ id: 'newest', content: { _tag: 'Notice', text: 'Cut', obstacle: { _tag: 'Eclipse' } } }),
      ]
      const { quit, threads } = yield* launch
      const newerOne = 'completed 5 Made by a newer Hearthside.'
      assert.deepStrictEqual(
        (yield* snapshot(threads, id)).items.map(
          ({ at, content, status }) => `${status} ${at} ${'text' in content && content.text}`,
        ),
        ['failed 5 known', newerOne, newerOne],
      )
      yield* quit
      const saved = db.prepare("SELECT json FROM items WHERE id LIKE 'new%' ORDER BY seq").all()
      db.close()
      assert.deepStrictEqual(
        saved.map(({ json }) => json),
        newer,
      )
    }),
  )

  it.effect('saves a long reply now and then, for a crash', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', '') })
      yield* emit({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'Once upon a time' })
      yield* snapshotIs(threads, id, ({ items }) => JSON.stringify(items).includes('Once upon a time'))
      const saved = () => {
        const db = new DatabaseSync(join(dir, 'data.db'), { readOnly: true })
        const rows = JSON.stringify(db.prepare('SELECT json FROM items').all())
        db.close()
        return rows
      }
      assert.notInclude(saved(), 'Once upon a time')
      yield* TestClock.adjust('10 seconds')
      assert.include(saved(), 'Once upon a time')
    }),
  )

  it.live('saves what a quit cuts off before it waits for the agents', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', '') })
      yield* emit({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'half a sen' })
      yield* snapshotIs(threads, id, ({ items }) => JSON.stringify(items).includes('half a sen'))
      conversation.closing = Duration.seconds(5)
      const quitting = yield* Effect.forkChild(quit, { startImmediately: true })
      const db = new DatabaseSync(join(dir, 'data.db'))
      const saved = () => JSON.stringify(db.prepare('SELECT * FROM items').all())
      yield* Effect.repeat(Effect.sleep('20 millis'), { until: () => saved().includes('was quit') }).pipe(soon)
      assert.notInclude(calls, 'closed')
      assert.include(saved(), 'half a sen')
      db.close()
      yield* Fiber.join(quitting)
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
        Effect.timeout('30 seconds'),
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

  it.live('tells the agent which messages the user sent, and not of those that go by themselves', () =>
    Effect.gen(function* () {
      const { dir, launch, own, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* rest.emit({ _tag: 'TurnStarted' })
      yield* threads.queueMessage(id, { text: 'b', images: [] }, 'afterTurn')
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* callIs(rest.calls, 'turn b')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(own, [true, true])
      yield* rest.emit({ _tag: 'TurnStarted' })
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      for (const by of ['later', 'followUp', 'check', 'pullRequest', 'limit'] as const) {
        yield* threads.sendTurn(id, by, [], by)
        yield* stateIs(threads, id, 'Running')
        yield* rest.emit({ _tag: 'TurnStarted' })
        yield* rest.emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      }
      yield* threads.tellRan(id, { text: 'It ran.', images: [], ran: { command: 'make', code: 0 } }, 0)
      yield* callIs(rest.calls, 'turn It ran.')
      assert.deepStrictEqual(own.slice(2), [false, false, false, false, false, false])
    }),
  )

  it.live('sends each turn with the settings of its thread, also after a restart', () =>
    Effect.gen(function* () {
      const { dir, launch, ready, sentWith, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      yield* first.threads.configureThread(id, CODEX, FAST)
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
      yield* threads.configureThread(id, CODEX, FAST)
      const project = yield* threads.addProject(dir)
      const { provider, settings } = yield* threads.createThread(project.id)
      assert.strictEqual(provider, 'codex')
      assert.deepStrictEqual(settings, { model: 'm', effort: 'max', speed: null, ultracode: null })
      yield* threads.configureThread(id, CODEX, { ...UNSET, model: 'm', effort: 'persistent' })
      const usual = { ...UNSET, model: 'm' }
      assert.deepStrictEqual((yield* threads.createThread(project.id, { like: id })).settings, usual)
      assert.deepStrictEqual((yield* threads.forkThread(id, null)).settings, usual)
    }),
  )

  it.live('starts a thread like the one it is told, whichever is newest', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('claude')
      const like = yield* newThread(threads, dir)
      yield* threads.configureThread(like, work, FAST)
      yield* threads.setPermission(like, 'edit')
      const { id: projectId } = yield* threads.addProject(dir)
      const { id: later } = yield* threads.createThread(projectId)
      yield* threads.configureThread(later, CODEX, UNSET)
      const next = Effect.gen(function* () {
        const { account, id, permission, settings } = yield* threads.createThread(projectId, { like })
        yield* threads.deleteThread(id)
        return { account, permission, settings }
      })
      const settings = { ...FAST, speed: null, ultracode: null }
      assert.deepStrictEqual(yield* next, { account: work, permission: 'edit', settings })
      yield* threads.setPermission(like, 'full')
      assert.deepStrictEqual(yield* next, { account: work, permission: 'ask', settings })
      yield* threads.removeAccount(work)
      assert.strictEqual((yield* next).account, CODEX)
    }),
  )

  it.live('starts the agent again with a changed permission, once the old one has stopped', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, permissions, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      conversation.closing = Duration.millis(200)
      yield* first.threads.setPermission(id, 'full')
      yield* chat(rest, first.threads, id, 'b')
      yield* first.threads.setPermission(id, 'full')
      yield* first.threads.sendTurn(id, 'c')
      yield* stateIs(first.threads, id, 'Running')
      assert.include((yield* Effect.flip(first.threads.setPermission(id, 'ask'))).message, 'still working')
      assert.deepStrictEqual(calls, ['start null', 'turn a', 'closed', 'start provider-1', 'turn b', 'turn c'])
      assert.deepStrictEqual(permissions, ['ask', 'full'])
      yield* first.quit
      const { threads } = yield* launch
      assert.strictEqual((yield* threadOf(threads, id))?.permission, 'full')
    }),
  )

  it.live('starts the agent again with what every thread was granted, also after a restart', () =>
    Effect.gen(function* () {
      const { calls, dir, granted, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      // Also while a turn is running, which it leaves alone.
      yield* first.threads.sendTurn(id, 'b')
      yield* stateIs(first.threads, id, 'Running')
      yield* first.threads.setGrant('memory', true)
      yield* first.threads.setGrant('memory', true)
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      yield* chat(rest, first.threads, id, 'c')
      assert.deepStrictEqual(calls, ['start null', 'turn a', 'turn b', 'closed', 'start provider-1', 'turn c'])
      yield* first.quit
      const { threads } = yield* launch
      yield* chat(rest, threads, id, 'd')
      yield* threads.setGrant('memory', false)
      yield* chat(rest, threads, id, 'e')
      assert.deepStrictEqual(granted, [[], ['memory'], ['memory'], []])
    }),
  )

  it.live('keeps an agent whose own grants are the same as before', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      /** Whether the next message is for a new agent. */
      const isNew = Effect.gen(function* () {
        calls.length = 0
        yield* chat(rest, threads, id, 'a')
        return calls.includes('closed')
      })
      const flip = (grant: Grant) => Effect.andThen(threads.setGrant(grant, true), threads.setGrant(grant, false))
      yield* isNew
      // Codex has nothing to do with the user's Chrome.
      yield* threads.setGrant('chrome', true)
      assert.isFalse(yield* isNew)
      yield* flip('memory')
      assert.isFalse(yield* isNew)
      yield* threads.setGrant('memory', true)
      assert.isTrue(yield* isNew)
      // It may write there anyway.
      yield* threads.setPermission(id, 'edit')
      assert.isTrue(yield* isNew)
      yield* threads.setGrant('memory', false)
      assert.isFalse(yield* isNew)

      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* isNew
      yield* threads.setGrant('memory', true)
      assert.isTrue(yield* isNew)
      // Only the order is another.
      yield* flip('chrome')
      yield* threads.setGrant('chrome', true)
      assert.isFalse(yield* isNew)
      yield* threads.setGrant('chrome', false)
      assert.isTrue(yield* isNew)
    }),
  )

  it.live('starts also when a newer version has granted something that this one doesn’t know', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      yield* first.threads.setGrant('chrome', true)
      yield* first.quit
      const newer = new DatabaseSync(join(dir, 'data.db'))
      newer.exec("INSERT INTO grants VALUES ('telepathy')")
      newer.close()
      const { threads } = yield* launch
      assert.deepStrictEqual((yield* Stream.runHead(threads.workspace).pipe(Effect.map(Option.getOrThrow))).grants, [
        'chrome',
      ])
    }),
  )

  it.live('tells an agent once what changed in the shared memory since its last message', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, memory, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const turns = () => calls.splice(0).filter((call) => call.startsWith('turn'))
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      // A new conversation reads the memory itself.
      yield* chat(rest, first.threads, id, 'a')
      yield* chat(rest, first.threads, id, 'b')
      memory.changed = 1
      yield* chat(rest, first.threads, id, 'c')
      yield* chat(rest, first.threads, id, 'd')
      assert.deepStrictEqual(turns(), ['turn a', 'turn b', 'turn news 1 c', 'turn d'])
      memory.changed = 2
      yield* first.quit
      const { threads } = yield* launch
      yield* chat(rest, threads, id, 'e')
      assert.deepStrictEqual(turns(), ['turn news 2 e'])
      const [oldest] = (yield* snapshot(threads, id)).items
      assert.isDefined(oldest?.at)
      assert.strictEqual(memory.began, oldest?.at)
      memory.changed = 3
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* chat(rest, threads, id, 'f')
      yield* chat(rest, threads, id, 'g')
      const [f, g] = turns()
      assert.notInclude(f, 'news')
      assert.strictEqual(g, 'turn g')
    }),
  )

  it.live('tells the shared context again to an agent that began anew from what its session started with', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready, ...rest } = yield* setup
      const { threads } = yield* launch
      yield* Deferred.succeed(ready, undefined)
      const id = yield* newThread(threads, dir)
      yield* chat({ emit, ...rest }, threads, id, 'a')
      yield* emit({ _tag: 'StartedOver', readsMemory: false })
      yield* emit({ _tag: 'Notice', text: 'shorter' })
      yield* chat({ emit, ...rest }, threads, id, 'b')
      yield* chat({ emit, ...rest }, threads, id, 'c')
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith('turn')),
        ['turn a', 'turn news 0 b', 'turn c'],
      )
    }),
  )

  it.live('takes the project’s files as they were when the agent’s process started for what it goes back to', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, memory, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat({ emit, ...rest }, first.threads, id, 'a')
      yield* first.quit
      memory.changed = 1
      const { threads } = yield* launch
      yield* chat({ emit, ...rest }, threads, id, 'b')
      memory.changed = 2
      yield* chat({ emit, ...rest }, threads, id, 'c')
      yield* emit({ _tag: 'StartedOver', readsMemory: false })
      yield* emit({ _tag: 'Notice', text: 'shorter' })
      yield* chat({ emit, ...rest }, threads, id, 'd')
      assert.strictEqual(memory.seen?.['project instructions'], '1')
    }),
  )

  it.live('starts a thread with the permission of the newest one, but never with full access', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const project = yield* threads.addProject(dir)
      const next = Effect.gen(function* () {
        const { id, permission } = yield* threads.createThread(project.id)
        yield* threads.deleteThread(id)
        return permission
      })
      assert.strictEqual(yield* next, 'ask')
      yield* threads.setPermission(id, 'edit')
      assert.strictEqual(yield* next, 'edit')
      yield* threads.setPermission(id, 'full')
      assert.strictEqual(yield* next, 'ask')
    }),
  )

  it.live('remembers how full a conversation is, until another account takes over', () =>
    Effect.gen(function* () {
      const { dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      const context = { used: 5, size: 10 }
      yield* rest.emit({ _tag: 'ContextUsed', context })
      yield* chat(rest, first.threads, id, 'b')
      assert.deepStrictEqual((yield* threadOf(first.threads, id))?.context, context)
      yield* first.quit
      const { threads } = yield* launch
      assert.deepStrictEqual((yield* threadOf(threads, id))?.context, context)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      assert.deepStrictEqual((yield* threadOf(threads, id))?.context, context)
      yield* chat(rest, threads, id, 'c')
      assert.isNull((yield* threadOf(threads, id))?.context)
      yield* rest.emit({ _tag: 'ContextUsed', context })
      yield* chat(rest, threads, id, 'd')
      yield* threads.configureThread(id, CLAUDE, { ...UNSET, effort: 'high' })
      assert.deepStrictEqual((yield* threadOf(threads, id))?.context, context)
      yield* threads.configureThread(id, CLAUDE, { ...UNSET, model: 'smaller' })
      assert.isNull((yield* threadOf(threads, id))?.context)
    }),
  )

  it.live('tells what fills a conversation only to who asks for it, and nobody else when only that changed', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      const partsAre = (threads: Service, name: string | null) =>
        threads.contextParts(id).pipe(
          Stream.takeUntil((parts) => (parts?.[0]?.name ?? null) === name),
          Stream.runDrain,
          soon,
        )
      const part = (name: string) => [{ name, tokens: 5, inside: [] }]
      const room = { used: 5, size: 10 }
      let told = 0
      const telling = yield* first.threads.workspace.pipe(
        Stream.runForEach(({ threads }) =>
          Effect.sync(() => {
            told++
            assert.isFalse(threads.some(({ context }) => context !== null && 'parts' in context))
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* partsAre(first.threads, null)
      yield* emit({ _tag: 'ContextUsed', context: { ...room, parts: part('one') } })
      yield* partsAre(first.threads, 'one')
      const before = told
      yield* emit({ _tag: 'ContextUsed', context: { ...room, parts: part('two') } })
      yield* partsAre(first.threads, 'two')
      assert.strictEqual(told, before)
      assert.deepStrictEqual((yield* threadOf(first.threads, id))?.context, room)
      yield* Fiber.interrupt(telling)
      yield* first.quit

      const { threads } = yield* launch
      assert.deepStrictEqual((yield* threadOf(threads, id))?.context, room)
      yield* partsAre(threads, 'two')
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      // As after a compaction.
      yield* emit({ _tag: 'ContextUsed', context: { used: 1, size: 10 } })
      yield* partsAre(threads, null)
      assert.deepStrictEqual((yield* threadOf(threads, id))?.context, { used: 1, size: 10 })
    }),
  )

  it.live('hands the messages to another agent once, and goes back for free before that', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* chat(rest, threads, id, 'a')
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.configureThread(id, CODEX, UNSET)
      yield* chat(rest, threads, id, 'b')
      yield* threads.configureThread(id, CLAUDE, UNSET)
      conversation.id = 'claude-1'
      yield* chat(rest, threads, id, 'c')
      yield* chat(rest, threads, id, 'd')

      const [, second = '', handedOver = '', last] = calls.filter((call) => call.startsWith('turn'))
      assert.strictEqual(second, 'turn b')
      assert.match(handedOver, /^turn <earlier_conversation>.*User: a\n\nCodex: re: a.*User: b.*c$/s)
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

  it.live('tells how a command ended that went on after its turn, also after a restart', () =>
    Effect.gen(function* () {
      const { dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const command = (name: string, status: Item['status'] = 'completed') => ({
        _tag: 'ItemUpdated' as const,
        item: {
          id: ItemId.make(name),
          status,
          content: { _tag: 'Command' as const, command: name, output: 'Started.' },
        },
      })
      const ended = (name: string, status: 'failed' | 'interrupted', said: string) =>
        rest.emit({ _tag: 'CommandEnded', itemId: ItemId.make(name), status, said })
      const shown = (threads: Service) =>
        Effect.map(snapshot(threads, id), ({ items }) =>
          items.flatMap(({ content, status }) =>
            content._tag === 'Command' ? [`${content.command} ${status}: ${content.output}`] : [],
          ),
        )
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* rest.emit({ _tag: 'TurnStarted' })
      yield* rest.emit(command('tests'))
      yield* rest.emit(command('server'))
      // Its result is still to come.
      yield* rest.emit(command('build', 'running'))
      yield* ended('build', 'failed', 'Build')
      yield* rest.emit(command('build'))
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      yield* ended('tests', 'failed', 'Exit code 3')
      yield* ended('unknown', 'failed', 'Of a subagent')
      // It wakes Claude.
      yield* rest.emit({ _tag: 'TurnStarted' })
      yield* stateIs(first.threads, id, 'Running')
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      assert.deepStrictEqual(yield* shown(first.threads), [
        'tests failed: Started.\nExit code 3',
        'server completed: Started.',
        'build completed: Started.',
      ])
      yield* first.quit

      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* ended('server', 'interrupted', '')
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(yield* shown(threads), [
        'tests failed: Started.\nExit code 3',
        'server interrupted: Started.',
        'build completed: Started.',
      ])
    }),
  )

  it.live('knows that what an agent left running ended when another one takes over', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const command = (name: string, output: string) =>
        emit({
          _tag: 'ItemUpdated',
          item: { id: ItemId.make(name), status: 'completed', content: { _tag: 'Command', command: name, output } },
        })
      const statuses = Effect.map(snapshot(threads, id), ({ items }) =>
        items.flatMap(({ content, status }) => (content._tag === 'Command' ? [`${content.command} ${status}`] : [])),
      )
      const say = Effect.fnUntraced(function* (text: string) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        if (text === 'a') {
          yield* command('server', `early\n${Transcript.STARTED}`)
          yield* command('tests', 'ok')
        }
        if (text === 'c') yield* command('watch', Transcript.STARTED)
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      yield* say('a')
      yield* say('b')
      assert.deepStrictEqual(yield* statuses, ['server completed', 'tests completed'])
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* say('c')
      assert.deepStrictEqual(yield* statuses, ['server interrupted', 'tests completed', 'watch completed'])
      assert.include(
        calls.findLast((call) => call.startsWith('turn')),
        'Codex ran (interrupted): server',
      )
      // The first one comes back, to a conversation that says nothing of this.
      yield* threads.configureThread(id, CODEX, UNSET)
      yield* say('d')
      assert.deepStrictEqual(yield* statuses, ['server interrupted', 'tests completed', 'watch interrupted'])
    }),
  )

  it.live('does not change settings in the middle of a turn', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      assert.include((yield* Effect.flip(threads.configureThread(id, CLAUDE, UNSET))).message, 'still working')
      assert.strictEqual((yield* threadOf(threads, id))?.provider, 'codex')
    }),
  )

  it.live('deletes a thread and stops its agent, whatever it is doing', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const first = yield* launch
      const starting = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(starting, 'a')
      yield* Effect.sync(() => calls.includes('start null')).pipe(
        Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: (isStarting) => isStarting }),
      )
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

  it.live('archives a thread with its agent stopped, and brings it back with the next message', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* rest.emit({ _tag: 'ItemUpdated', item: reply('running', 'half') })
      conversation.closing = Duration.millis(200)
      const archiving = yield* Effect.forkChild(first.threads.archive(id, true))
      yield* first.threads.workspace.pipe(
        Stream.takeUntil(({ threads }) => threads.some((thread) => thread.archived)),
        Stream.runDrain,
      )
      // Still on its way out.
      assert.include((yield* Effect.flip(first.threads.sendTurn(id, 'b'))).message, 'still working')
      yield* Fiber.join(archiving)
      assert.deepStrictEqual(calls, ['start null', 'turn a', 'closed'])
      const archived = yield* threadOf(first.threads, id)
      // Brought back, say after a slip, it can go on.
      const state = {
        _tag: 'Failed',
        reason: 'Stopped when the chat was put away.',
        obstacle: { _tag: 'CutOff' },
      } as const
      assert.deepStrictEqual([archived?.archived, archived?.unread, archived?.state], [true, null, state])
      assert.strictEqual((yield* snapshot(first.threads, id)).items.at(-2)?.status, 'interrupted')
      yield* first.quit

      const { threads } = yield* launch
      assert.isTrue((yield* threadOf(threads, id))?.archived)
      const watching = yield* threads.watch(id).pipe(
        Stream.takeUntil((event) => event._tag === 'ItemUpserted' && event.item.content._tag === 'AgentMessage'),
        Stream.runDrain,
        Effect.forkChild,
      )
      yield* threads.sendTurn(id, 'c')
      yield* stateIs(threads, id, 'Running')
      assert.isFalse((yield* threadOf(threads, id))?.archived)
      // An agent that waits is stopped too, and the thread stays usable for who has it open.
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      yield* rest.emit({ _tag: 'TimerChanged', timer: { at: null } })
      yield* rest.emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'dev', name: 'dev server' }] })
      yield* threads.workspace.pipe(
        Stream.takeUntil((w) => w.threads.some(({ background }) => background.length > 0)),
        Stream.runDrain,
      )
      yield* threads.archive(id, true)
      assert.strictEqual(calls.at(-1), 'closed')
      assert.deepStrictEqual((yield* threadOf(threads, id))?.background, [])
      assert.isNull((yield* threadOf(threads, id))?.timer)
      // Nor does that wake it any more, so it can go on once it is back.
      const reason = 'Putting the chat away ended the timer that Codex had set, and what was still running: dev server'
      const cutOff = { _tag: 'Failed', reason, obstacle: { _tag: 'CutOff' } } as const
      assert.deepStrictEqual((yield* threadOf(threads, id))?.state, cutOff)
      assert.isNull((yield* threadOf(threads, id))?.unread)
      yield* threads.sendTurn(id, 'd')
      yield* stateIs(threads, id, 'Running')
      yield* rest.emit({ _tag: 'ItemUpdated', item: reply('completed', 'back') })
      yield* Fiber.join(watching)
    }),
  )

  it.live('has Claude take a step once more, and leaves nothing of it in the chat', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* Deferred.succeed(ready, undefined)
      const step = ItemId.make('step')
      const none = 'Only Claude can go back to a step, in a conversation that it still has.'
      const why = (step: string) =>
        Effect.map(Effect.flip(threads.askAgain(id, ItemId.make(step))), ({ message }) => message)
      assert.strictEqual(yield* why('step'), none)
      yield* threads.configureThread(id, AccountId.make('claude'), { ...UNSET, model: 'opus' })
      // Nothing was said yet.
      assert.strictEqual(yield* why('step'), none)
      yield* threads.sendTurn(id, 'one')
      yield* callIs(calls, 'turn one')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      // What a command changed has a step of its own here, which Claude knows only as the command.
      const diff = [{ path: 'a.ts', kind: 'update', diff: '' }] as const
      yield* emit({ _tag: 'CommandChanged', command: ItemId.make('sed'), changes: diff })
      yield* snapshotIs(threads, id, ({ items }) => items.some(({ content }) => content._tag === 'FileChange'))
      const before = yield* snapshot(threads, id)
      assert.deepStrictEqual(yield* threads.askAgain(id, step), [DID])
      assert.match(calls.at(-1) ?? '', /^claude again \S+ step own opus$/)
      const changes = before.items.find(({ content }) => content._tag === 'FileChange')
      yield* threads.askAgain(id, changes?.id ?? step)
      assert.match(calls.at(-1) ?? '', /^claude again \S+ sed own opus$/)
      assert.strictEqual(yield* why('gone'), 'No such step.')
      assert.deepStrictEqual(yield* snapshot(threads, id), before)
    }),
  )

  it.live('asks an agent something on the side, also at work, and leaves nothing of it in the chat', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const why = (question: string) =>
        Effect.map(Effect.flip(threads.askSide(id, question, [])), ({ message }) => message)
      assert.strictEqual(yield* why('Why?'), 'Codex isn’t running in this chat now.')
      assert.deepStrictEqual(calls, [])
      const sending = yield* Effect.forkChild(threads.sendTurn(id, 'one'))
      yield* callIs(calls, 'start null')
      assert.strictEqual(yield* why('Why?'), 'Codex is still starting. Ask again in a moment.')
      yield* Deferred.succeed(ready, undefined)
      yield* Fiber.join(sending)
      yield* callIs(calls, 'turn one')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      const before = yield* snapshot(threads, id)
      const answer = yield* threads.askSide(id, 'And now?', [{ question: 'Why?', answer: 'Because.' }])
      assert.strictEqual(answer, 'Yes.')
      assert.strictEqual(calls.at(-1), 'aside Because. And now?')
      assert.strictEqual(yield* why('fail'), 'Needs a tool.')
      assert.deepStrictEqual(yield* snapshot(threads, id), before)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      yield* threads.configureThread(id, AccountId.make('local'), UNSET)
      assert.strictEqual(yield* why('Why?'), 'A local model can’t answer on the side.')
      yield* quit
    }).pipe(Effect.scoped),
  )

  it.effect('stops an agent after half an hour without a turn, unless it left something running', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, leftRunning, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const turn = Effect.fnUntraced(function* (text: string) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      const stops = () => calls.filter((call) => call === 'closed').length
      yield* turn('a')
      yield* TestClock.adjust('20 minutes')
      yield* turn('b')
      yield* TestClock.adjust('29 minutes')
      assert.strictEqual(stops(), 0)
      leftRunning.is = true
      yield* TestClock.adjust('1 hour')
      assert.strictEqual(stops(), 0)
      yield* threads.sendTurn(id, 'c')
      yield* stateIs(threads, id, 'Running')
      leftRunning.is = false
      yield* TestClock.adjust('1 hour')
      assert.strictEqual(stops(), 0)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      yield* TestClock.adjust('31 minutes')
      assert.strictEqual(stops(), 1)
      yield* turn('d')
      assert.deepStrictEqual(calls.slice(-2), ['start provider-1', 'turn d'])
      yield* quit
    }).pipe(Effect.scoped),
  )

  it.effect('keeps a guess of the next message until the next turn has ended, however that ends', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const guessIs = (guess: string | null) =>
        first.threads.workspace.pipe(
          Stream.filter(({ threads }) => threads.some((thread) => thread.id === id && thread.guess === guess)),
          Stream.runHead,
        )
      const start = Effect.fnUntraced(function* (text: string) {
        yield* first.threads.sendTurn(id, text)
        yield* stateIs(first.threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
      })
      const end = (reason?: string) => emit({ _tag: 'TurnEnded', failure: reason === undefined ? null : { reason } })
      const guessed = { _tag: 'Guessed', text: 'commit this' } as const
      yield* start('a')
      yield* end()
      yield* emit(guessed)
      yield* guessIs('commit this')
      yield* TestClock.adjust('31 minutes')
      assert.include(calls, 'closed')
      yield* guessIs('commit this')

      yield* start('b')
      yield* end('It broke.')
      yield* guessIs(null)
      yield* start('c')
      // It was about the turn before.
      yield* emit(guessed)
      yield* end()
      yield* stateIs(first.threads, id, 'Idle')
      yield* guessIs(null)

      yield* emit(guessed)
      yield* guessIs('commit this')
      yield* first.quit
      const { quit, threads } = yield* launch
      assert.isNull((yield* threads.findThread(id)).guess)
      yield* quit
    }).pipe(Effect.scoped),
  )

  it.effect('keeps an agent that got a message while it was asked whether it is done', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, leftRunning, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const [asked, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      leftRunning.looking = Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer))
      yield* TestClock.adjust('31 minutes')
      yield* Deferred.await(asked)
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* Deferred.succeed(answer, undefined)
      yield* TestClock.adjust('1 second')
      assert.notInclude(calls, 'closed')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.strictEqual(calls.at(-1), 'turn b')
      yield* quit
    }).pipe(Effect.scoped),
  )

  it.live('only calls a command stopped when the turn was, not when it goes on in the background', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const turn = Effect.fnUntraced(function* (failure: string | null, isLeft = false) {
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        const content = { _tag: 'Command', command: 'pnpm dev', output: '' } as const
        const itemId = ItemId.make(`dev-${failure}-${isLeft}`)
        yield* emit({ _tag: 'ItemUpdated', item: { id: itemId, status: 'running', content } })
        yield* emit({
          _tag: 'TurnEnded',
          failure: failure === null ? null : { reason: failure },
          ...(isLeft && { goesOn: [itemId] }),
        })
        yield* stateIs(threads, id, failure === null ? 'Idle' : 'Failed')
        return (yield* snapshot(threads, id)).items.find((item) => item.id === itemId)?.status
      })
      assert.strictEqual(yield* turn(null), 'completed')
      assert.strictEqual(yield* turn('Gone.'), 'interrupted')
      assert.strictEqual(yield* turn('Gone.', true), 'completed')
    }).pipe(Effect.scoped),
  )

  it.live('keeps the newest line of what was left running for whoever looks, but not for good', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'b', name: 'pnpm dev' }] })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      for (const line of ['one', 'two']) yield* emit({ _tag: 'TaskPrinted', printed: { id: 'b', line, at: 5 } })
      yield* snapshotIs(threads, id, ({ printed }) => printed.some(({ line }) => line === 'two'))
      assert.deepStrictEqual((yield* snapshot(threads, id)).printed, [{ id: 'b', line: 'two', at: 5 }])
      yield* quit
      const again = yield* launch
      assert.deepStrictEqual((yield* snapshot(again.threads, id)).printed, [])
    }).pipe(Effect.scoped),
  )

  it.live('tells how a command of Codex ended that went on after its turn, but not one that you stopped', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const step = (name: string, status: Item['status']) => {
        const content = { _tag: 'Command', command: `${name}\n# more`, output: '' } as const
        return emit({ _tag: 'ItemUpdated', item: { id: ItemId.make(name), status, content } })
      }
      const begin = Effect.andThen(threads.sendTurn(id, 'a'), stateIs(threads, id, 'Running'))
      const end = Effect.suspend(() =>
        Effect.andThen(emit({ _tag: 'TurnEnded', failure: null }), stateIs(threads, id, 'Idle')),
      )
      const names = ['good', 'bad', 'stopped', 'seen', 'during']
      const run = Effect.gen(function* () {
        yield* begin
        yield* step('waited for', 'running')
        yield* step('waited for', 'failed')
        for (const name of names) yield* step(name, 'running')
        yield* end
      })
      const isUnread = Effect.map(threads.findThread(id), ({ unread }) => unread !== null)
      const isTold = (text: string) =>
        snapshotIs(threads, id, ({ items }) =>
          items.some(({ content }) => content._tag === 'Notice' && content.text === text && content.news === true),
        )
      const read = Effect.andThen(threads.look([id], true), threads.look([], true))
      yield* run
      yield* read
      assert.isFalse(yield* isUnread)
      yield* step('good', 'completed')
      yield* isTold('Done: good')
      yield* Effect.repeat(Effect.sleep('5 millis'), { until: () => isUnread }).pipe(soon)
      yield* read
      yield* step('stopped', 'interrupted')
      yield* step('bad', 'failed')
      yield* isTold('Failed: bad')
      yield* Effect.repeat(Effect.sleep('5 millis'), { until: () => isUnread }).pipe(soon)
      yield* threads.look([id], true)
      yield* step('seen', 'completed')
      yield* isTold('Done: seen')
      assert.isFalse(yield* isUnread)
      yield* threads.look([], true)
      yield* begin
      yield* step('during', 'failed')
      yield* isTold('Failed: during')
      assert.isFalse(yield* isUnread)
      yield* end
      const notices = (yield* snapshot(threads, id)).items.flatMap(({ content }) =>
        content._tag === 'Notice' ? [content.text] : [],
      )
      assert.deepStrictEqual(notices, ['Done: good', 'Failed: bad', 'Done: seen', 'Failed: during'])

      // One click tells Codex of those since your last message, once.
      yield* threads.tellEnded(id)
      yield* threads.tellEnded(id)
      yield* stateIs(threads, id, 'Running')
      yield* end
      yield* threads.tellEnded(id)
      const told = () =>
        Effect.map(snapshot(threads, id), ({ items }) =>
          items.flatMap(({ content }) =>
            content._tag === 'UserMessage' && content.by === 'ended' ? [content.text] : [],
          ),
        )
      assert.deepStrictEqual(yield* told(), [
        'This command, which you left running, is over:\n\n```\nduring\n# more\n```\n\nIt failed and printed nothing.\n\nGo on with what you were waiting for.',
      ])
      assert.isFalse(yield* threads.isAlone(id))
      yield* begin
      for (const name of ['one', 'two']) yield* step(name, 'running')
      yield* end
      yield* step('one', 'completed')
      yield* step('two', 'failed')
      yield* isTold('Failed: two')
      yield* threads.tellEnded(id)
      yield* stateIs(threads, id, 'Running')
      yield* end
      const [, both, ...more] = yield* told()
      assert.deepStrictEqual(more, [])
      assert.match(both ?? '', /one\n# more\n```\n\nIt ended well[\s\S]*two\n# more\n```\n\nIt failed/)

      // Claude hears of it and goes on by itself.
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* run
      yield* step('good', 'failed')
      yield* step('bad', 'failed')
      yield* snapshotIs(threads, id, ({ items }) => items.findLast((it) => it.id === 'bad')?.status === 'failed')
      const texts = JSON.stringify((yield* snapshot(threads, id)).items)
      assert.strictEqual(texts.split('"Failed: ').length, 4)
    }).pipe(Effect.scoped),
  )

  it.live('knows the message whose reply was the first that you missed, also after a restart', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const from = Effect.fnUntraced(function* (threads: Service) {
        const { unreadFrom } = yield* threads.findThread(id)
        const item = (yield* snapshot(threads, id)).items.find((it) => it.id === unreadFrom)
        return item?.content._tag === 'UserMessage' ? item.content.text : unreadFrom
      })
      const next = (text: string) =>
        Effect.andThen(
          emit({ _tag: 'TurnEnded', failure: null }),
          // Not before the agent has it.
          Effect.repeat(Effect.sleep('5 millis'), { until: () => calls.at(-1)?.endsWith(` ${text}`) === true }),
        ).pipe(soon)
      const { look, queueMessage, sendTurn } = first.threads
      yield* sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      for (const text of ['b', 'c', 'd']) yield* queueMessage(id, { text, images: [] }, 'afterTurn')
      yield* next('b')
      assert.strictEqual(yield* from(first.threads), 'a')
      // Looked at in between.
      yield* look([id], true)
      assert.isNull(yield* from(first.threads))
      yield* next('c')
      assert.isNull(yield* from(first.threads))
      yield* look([], true)
      yield* next('d')
      assert.strictEqual(yield* from(first.threads), 'c')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(first.threads, id, 'Idle')
      assert.strictEqual(yield* from(first.threads), 'c')
      yield* first.quit

      const again = yield* launch
      assert.strictEqual(yield* from(again.threads), 'c')
      yield* again.threads.look([id], true)
      yield* again.threads.look([], true)
      yield* again.threads.setUnread(id)
      assert.isNotNull((yield* again.threads.findThread(id)).unread)
      assert.isNull(yield* from(again.threads))
      yield* again.quit
    }),
  )

  it.live('knows how long the newest turn took, from what began it', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready, steering } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      steering.works = true
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const { findThread, sendTurn } = first.threads
      const worked = Effect.map(findThread(id), (thread) => thread.worked)
      const pause = Effect.sleep('20 millis')
      const end = Effect.fnUntraced(function* (failure: { readonly reason: string } | null = null) {
        yield* emit({ _tag: 'TurnEnded', failure })
        yield* stateIs(first.threads, id, failure ? 'Failed' : 'Idle')
        const { from = 0, to = 0 } = (yield* worked) ?? {}
        assert.isAtLeast((to ?? 0) - from, 20)
        return { from, to }
      })
      assert.isNull(yield* worked)
      const before = Date.now()
      yield* sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      const began = yield* worked
      assert.isNull(began?.to)
      assert.isAtLeast(began?.from ?? 0, before)
      yield* pause
      // Read as it goes.
      yield* first.threads.queueMessage(id, { text: 'b', images: [] }, 'now')
      const [joined] = (yield* findThread(id)).queue
      if (!joined) return assert.fail('not queued')
      yield* emit({ _tag: 'Steered', id: joined.id })
      yield* snapshotIs(first.threads, id, ({ items }) => JSON.stringify(items).includes('"during":true'))
      const own = yield* end({ reason: 'It broke.' })
      assert.strictEqual(own.from, began?.from)

      // The agent begins one itself.
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(first.threads, id, 'Running')
      assert.isAtLeast((yield* worked)?.from ?? 0, own.to ?? 0)
      yield* pause
      const woken = yield* end()

      // The rounds of a chat that is kept going are one piece of work, and so is putting right what a check found.
      for (const by of ['keepGoing', 'check'] as const) {
        yield* sendTurn(id, by, [], by, undefined, woken.from + 1)
        yield* stateIs(first.threads, id, 'Running')
        assert.deepStrictEqual(yield* worked, { from: woken.from, to: null })
        yield* pause
        assert.strictEqual((yield* end()).from, woken.from)
      }
      // Not when that was switched on only later.
      yield* pause
      yield* sendTurn(id, 'late', [], 'keepGoing', undefined, Date.now())
      yield* stateIs(first.threads, id, 'Running')
      assert.isAbove((yield* worked)?.from ?? 0, woken.to ?? 0)
      yield* pause
      yield* end()
      const last = yield* worked
      const [item] = (yield* snapshot(first.threads, id)).items
      if (!item) return assert.fail('nothing there')
      assert.isNull((yield* first.threads.forkThread(id, item.id)).worked)
      yield* first.quit

      const second = yield* launch
      assert.deepStrictEqual((yield* second.threads.findThread(id)).worked, last)
      yield* second.threads.sendTurn(id, 'c')
      yield* stateIs(second.threads, id, 'Running')
      yield* second.quit
      const third = yield* launch
      const cut = (yield* third.threads.findThread(id)).worked
      assert.isNull(cut?.to)
      assert.isAbove(cut?.from ?? 0, last?.to ?? 0)
      yield* third.quit
    }),
  )

  it.live('counts what goes on by itself after a limit as the same work, with the wait', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const limit = { period: '5 hours', model: null }
      const obstacle = { _tag: 'Limit', limit, resetsAt: Date.now() } as const
      yield* emit({ _tag: 'TurnEnded', failure: { reason: 'Used up.', obstacle } })
      yield* stateIs(threads, id, 'Failed')
      const from = (yield* threads.findThread(id)).worked?.from
      yield* Effect.sleep('20 millis')
      yield* threads.continueAfterLimit(id, 'limit')
      yield* threads.sendQueued(id, 'limit')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual((yield* threads.findThread(id)).worked, { from: from ?? 0, to: null })
    }),
  )

  it.live('counts what the agent begins while a check decides as the same work', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const from = (yield* threads.findThread(id)).worked?.from
      yield* threads.unsettle(id, 'resting')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual((yield* threads.findThread(id)).worked, { from: from ?? 0, to: null })
    }),
  )

  it.live('takes the reply of the turn that went on for the first that you missed, not what was cut off', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: { reason: 'Used up' } })
      yield* stateIs(threads, id, 'Failed')
      assert.isNull((yield* threads.findThread(id)).unreadFrom)
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const { unreadFrom } = yield* threads.findThread(id)
      const from = (yield* snapshot(threads, id)).items.find((it) => it.id === unreadFrom)
      assert.deepInclude(from?.content, { _tag: 'UserMessage', text: 'b' })
    }),
  )

  it.live('deletes a thread whose agent is still stopping because it was archived', () =>
    Effect.gen(function* () {
      const { conversation, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'half') })
      conversation.closing = Duration.millis(200)
      const archiving = yield* Effect.forkChild(threads.archive(id, true))
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some((thread) => thread.archived)),
        Stream.runDrain,
      )
      yield* threads.deleteThread(id)
      yield* Fiber.join(archiving)
      const db = new DatabaseSync(join(dir, 'data.db'))
      assert.deepStrictEqual(
        [db.prepare('SELECT * FROM items').all(), db.prepare('SELECT * FROM threads').all()],
        [[], []],
      )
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

  it.live('lists models once per project, but tries again after a failure or when there were none', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, listing } = yield* setup
      const { threads } = yield* launch
      const { id } = yield* threads.addProject(dir)
      listing.fails = true
      assert.include((yield* Effect.flip(threads.listModels(id, CODEX))).message, 'not signed in')
      listing.fails = false
      listing.isEmpty = true
      yield* threads.listModels(id, CODEX)
      listing.isEmpty = false
      yield* threads.listModels(id, CODEX)
      yield* threads.listModels(id, CODEX)
      assert.deepStrictEqual(calls, ['models true', 'models true', 'models true'])
    }),
  )

  it.effect('lists models again for whoever needs a newer list than the one it has', () =>
    Effect.gen(function* () {
      const { calls, dir, launch } = yield* setup
      const { threads } = yield* launch
      const { id } = yield* threads.addProject(dir)
      const list = (maxAge?: number) => threads.listModels(id, CODEX, maxAge)
      yield* list()
      yield* TestClock.adjust('50 seconds')
      yield* list(60_000)
      yield* TestClock.adjust('1 minute')
      yield* list()
      assert.lengthOf(calls, 1)
      // Two at once share it.
      yield* Effect.all([list(60_000), list(60_000)], { concurrency: 2 })
      yield* list(60_000)
      assert.lengthOf(calls, 2)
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

  it.live('makes up for changes to the database that an earlier build skipped', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      yield* newThread(first.threads, dir)
      yield* first.quit
      const db = new DatabaseSync(join(dir, 'data.db'))
      withoutCare(db)
      db.exec('ALTER TABLE threads DROP COLUMN queue; DELETE FROM effect_sql_migrations WHERE migration_id IN (9, 17)')
      const newest = db.prepare('SELECT max(migration_id) AS id FROM effect_sql_migrations').get()?.id
      yield* (yield* launch).quit
      assert.isTrue(existsSync(join(dir, `data.db.${newest}`)))
      db.exec('SELECT queue FROM threads; SELECT * FROM care; SELECT checkCommand FROM projects')
      db.close()
      yield* (yield* launch).quit
    }),
  )

  it.live('copies the database before a change that it lacks, also when it has one of another build', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      yield* (yield* launch).quit
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.exec(`ALTER TABLE schedules DROP COLUMN ranFor;
        DELETE FROM effect_sql_migrations WHERE migration_id = 39;
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (37, 'of_another_build')`)
      const newest = db.prepare('SELECT max(migration_id) AS id FROM effect_sql_migrations').get()?.id
      const copies = () => readdirSync(dir).filter((file) => /^data\.db\.\d+$/.test(file))
      yield* (yield* launch).quit
      assert.deepStrictEqual(copies(), [`data.db.${newest}`])
      db.exec('SELECT ranFor FROM schedules')
      db.close()
      rmSync(join(dir, `data.db.${newest}`))
      yield* (yield* launch).quit
      assert.deepStrictEqual(copies(), [])
    }),
  )

  it.live('leaves no empty chat behind when a fork or a conversation brought in can’t be saved', () =>
    Effect.gen(function* () {
      const { dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const { threads } = first
      const id = yield* newThread(threads, dir)
      yield* chat(rest, threads, id, 'a')
      const last = (yield* snapshot(threads, id)).items.at(-1)?.id ?? assert.fail()
      const { projectId } = yield* threads.findThread(id)
      const account = { id: CLAUDE, provider: 'claude', kind: 'own', name: 'Claude' } as const
      const conversation = {
        providerThreadId: 'theirs',
        title: 'Old',
        worktree: null,
        items: [reply('completed', 'b')],
      }
      const disk = breaking(dir)
      disk.fail('items')
      const failed = [
        yield* Effect.exit(threads.forkThread(id, last)),
        yield* Effect.exit(threads.adoptThread(projectId, account, conversation)),
      ]
      assert.isTrue(failed.every(Exit.isFailure))
      disk.mend()
      yield* first.quit
      const again = yield* launch
      const [now] = yield* Stream.runCollect(Stream.take(again.threads.workspace, 1))
      assert.deepStrictEqual(
        now?.threads.map((thread) => thread.id),
        [id],
      )
    }),
  )

  it.live('hands its own messages to an agent that no longer has the conversation', () =>
    Effect.gen(function* () {
      const { calls, dir, forgotten, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* chat(rest, first.threads, id, 'a')
      yield* first.quit
      forgotten.is = true
      const { threads } = yield* launch
      yield* chat(rest, threads, id, 'b')
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith('start')),
        ['start null', 'start provider-1', 'start null'],
      )
      assert.match(
        calls.findLast((call) => call.startsWith('turn')) ?? '',
        /<earlier_conversation>\nYou \(“Codex” below\) worked on this until now.*User: a\n\nCodex: re: a.* b$/s,
      )
    }),
  )

  it.live('remembers which chats are working, for when the app crashes', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const db = new DatabaseSync(join(dir, 'data.db'))
      const working = () => db.prepare("SELECT value FROM settings WHERE key = 'working'").get()?.value
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const [message] = (yield* snapshot(threads, id)).items
      assert.strictEqual(working(), JSON.stringify([[id, message?.id]]))
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.strictEqual(working(), '[]')
      db.close()
      yield* quit
    }),
  )

  const stateNow = (threads: Service, id: ThreadId) => Effect.map(threads.findThread(id), ({ state }) => state)

  it.live('ends the turn when the chat can’t be saved, and goes on with the next message', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const disk = breaking(dir)
      const full = { _tag: 'Failed', reason: 'The disk is full. Free some space, then try again.' } as const

      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      const approval = {
        _tag: 'Action',
        id: ApprovalId.make('1'),
        title: 'x',
        detail: '',
        reason: null,
        options: [],
      } as const
      yield* emit({ _tag: 'ApprovalRequested', approval })
      yield* stateIs(threads, id, 'AwaitingApproval')
      disk.fail('items')
      yield* emit({ _tag: 'ItemUpdated', item: reply('running', 'half') })
      yield* stateIs(threads, id, 'Failed')
      assert.deepStrictEqual(yield* stateNow(threads, id), full)
      const { approvals, items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(approvals, [])
      assert.isFalse(items.some(({ status }) => status === 'running'))
      const notices = items.filter(({ content }) => content._tag === 'Notice')
      assert.lengthOf(notices, 1)
      yield* Effect.suspend(() => (calls.includes('closed') ? Effect.void : Effect.fail('open'))).pipe(
        Effect.retry(Schedule.spaced('10 millis')),
        soon,
      )

      // Nobody looked, so it is news. It no longer is once they do, saved or not.
      const unread = Effect.map(threads.findThread(id), ({ unread }) => unread)
      assert.isNumber(yield* unread)
      disk.mend()
      disk.fail('threads')
      yield* threads.look([id], true)
      assert.isNull(yield* unread)

      // The message can't be saved either.
      assert.include((yield* Effect.flip(threads.sendTurn(id, 'b'))).message, 'The disk is full')
      assert.deepStrictEqual(yield* stateNow(threads, id), full)
      disk.mend()
      disk.fail('threads', 'odd')
      assert.include((yield* Effect.flip(threads.sendTurn(id, 'c'))).message, 'could not be saved. odd')
      assert.isNull(yield* unread)
      disk.mend()

      yield* threads.sendTurn(id, 'd')
      yield* stateIs(threads, id, 'Running')
      assert.include(calls.at(-1), ' d')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
    }),
  )

  it.live('ends the turn when the chat can’t be saved while it starts or ends', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const disk = breaking(dir)
      yield* threads.sendTurn(id, 'a')
      disk.fail('items')
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Failed')
      disk.mend()

      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, { text: 'c', images: [] }, 'afterTurn')
      disk.fail('items')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Failed')
      disk.mend()
      // It is still in the queue, and would go twice.
      assert.isNull(unsentIn((yield* snapshot(threads, id)).items))
      yield* threads.sendQueued(id)
      yield* stateIs(threads, id, 'Running')
      assert.include(calls.at(-1), ' c')
      assert.deepStrictEqual((yield* threads.findThread(id)).queue, [])
    }),
  )

  it.live('doesn’t show a no that can’t be passed on', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const rest = { title: 'Run this?', detail: '', reason: null, options: ['accept', 'decline'] } as const
      const approval = { _tag: 'Action', id: ApprovalId.make('1'), ...rest } as const
      yield* emit({ _tag: 'ApprovalRequested', approval })
      yield* stateIs(threads, id, 'AwaitingApproval')
      const refuse = threads.respond(id, approval.id, { _tag: 'Refusal', because: 'Use pnpm.' })
      const answers = Effect.map(snapshot(threads, id), ({ items }) =>
        items.filter(({ content }) => content._tag === 'Answers'),
      )
      const disk = breaking(dir)
      disk.fail('items')
      assert.isTrue(Exit.hasDies(yield* Effect.exit(refuse)))
      assert.deepStrictEqual(yield* answers, [])
      assert.isFalse(calls.some((call) => call.startsWith('respond')))
      disk.mend()
      yield* refuse
      assert.lengthOf(yield* answers, 1)
    }),
  )

  it.live('leaves a message to send again only when a failure kept it from the agent', () =>
    Effect.gen(function* () {
      const { crash, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const unsent = Effect.map(snapshot(threads, id), ({ items }) => unsentIn(items))
      yield* threads.sendTurn(id, 'a')
      yield* threads.interrupt(id)
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.prepareWorktree(id, () => new Rejected({ message: 'No such branch.' }))
      yield* Effect.flatMap(threads.isPreparing(id), (is) => (is ? Effect.fail('not yet') : Effect.void)).pipe(
        Effect.retry(Schedule.spaced('5 millis')),
        soon,
      )
      const { items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(items.at(-1)?.content, { _tag: 'Notice', text: 'No such branch.' })
      assert.isNull(yield* unsent, 'the user stopped it')

      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      assert.deepStrictEqual(yield* unsent, { text: 'b', images: [] })
    }),
  )

  it.live('sends an agent’s own follow-up again, once, and still as that', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.setPermission(id, 'edit')
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* threads.queueMessage(id, { text: 'queued', images: [] }, 'afterTurn')
      yield* threads.interrupt(id)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.include((yield* Effect.flip(threads.sendAgain(id))).message, 'nothing to send again')

      const text = `${SET_BY_AGENT}look`
      yield* threads.sendTurn(id, text, [], 'followUp')
      yield* stateIs(threads, id, 'Running')
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      yield* threads.sendAgain(id)
      yield* Effect.flip(threads.sendAgain(id))
      yield* stateIs(threads, id, 'Running')
      assert.strictEqual(calls.at(-1), `turn ${text}`)
      yield* emit({ _tag: 'TurnStarted' })
      yield* snapshotIs(threads, id, ({ items }) => items.at(-1)?.status === 'completed')
      const sent = (yield* snapshot(threads, id)).items.flatMap(({ content, status }) =>
        content._tag === 'UserMessage' && content.by ? [[content.by, content.text, status]] : [],
      )
      assert.deepStrictEqual(sent, [
        ['followUp', text, 'failed'],
        ['followUp', text, 'completed'],
      ])
      yield* emit({ _tag: 'TurnEnded', failure: null })
      // The user is there, so what they queued follows.
      yield* Effect.suspend(() => (calls.at(-1) === 'turn queued' ? Effect.void : Effect.fail('not yet'))).pipe(
        Effect.retry(Schedule.spaced('10 millis')),
        soon,
      )

      // What the app sends to go on is the user's own once they send it, and they are there.
      for (const by of ['limit', 'signIn'] as const) {
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
        yield* threads.sendTurn(id, 'go on', [], by, undefined, undefined, { worksApart: false })
        yield* stateIs(threads, id, 'Running')
        assert.isTrue(yield* threads.isAlone(id))
        yield* crash()
        yield* stateIs(threads, id, 'Failed')
        yield* threads.sendAgain(id)
        const last = (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')
        assert(last?.content._tag === 'UserMessage' && last.content.text === 'go on')
        assert.isUndefined(last.content.by)
        assert.isFalse(yield* threads.isAlone(id))
        yield* stateIs(threads, id, 'Running')
      }
    }),
  )

  it.live('says at once that a message can’t be sent again while the worktree is being made', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.fail(ready, new ProviderError({ message: 'no agent' }))
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Failed')
      const starts = () => calls.filter((call) => call.startsWith('start')).length
      const made = yield* Deferred.make<{ worktree: Worktree; notices: ReadonlyArray<string> }, Rejected>()
      yield* threads.prepareWorktree(id, () => Deferred.await(made))
      const { message } = yield* Effect.flip(threads.sendAgain(id)).pipe(soon)
      assert.include(message, 'still being made')
      mkdirSync(join(dir, 'one'))
      yield* Deferred.succeed(made, { worktree: { path: join(dir, 'one'), base: 'main' }, notices: ['Mind this.'] })
      yield* Effect.flatMap(threads.isPreparing(id), (is) => (is ? Effect.fail('not yet') : Effect.void)).pipe(
        Effect.retry(Schedule.spaced('5 millis')),
        soon,
      )
      assert.strictEqual(starts(), 1)
      yield* threads.sendAgain(id)
      yield* stateIs(threads, id, 'Failed')
      assert.strictEqual(starts(), 2)
    }),
  )

  it.live('leaves a message to send again that a quit kept from the agent', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* first.quit
      const { threads } = yield* launch
      assert.deepStrictEqual(unsentIn((yield* snapshot(threads, id)).items), { text: 'a', images: [] })
    }),
  )

  for (const how of ['quit', 'crash', 'archive'] as const)
    it.live(`leaves a message to send again that the agent took but had not begun: ${how}`, () =>
      Effect.gen(function* () {
        const { calls, dir, emit, launch, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const first = yield* launch
        const id = yield* newThread(first.threads, dir)
        const cutOff = Effect.fnUntraced(function* (app: Effect.Success<typeof launch>) {
          if (how === 'archive') {
            yield* app.threads.archive(id, true)
            yield* app.threads.archive(id, false)
            return app
          }
          // After a crash the first app is still there, as one can't be had in one process.
          if (how === 'quit') yield* app.quit
          return yield* launch
        })
        yield* first.threads.sendTurn(id, 'a')
        yield* stateIs(first.threads, id, 'Running')
        const second = yield* cutOff(first)
        assert.deepStrictEqual(unsentIn((yield* snapshot(second.threads, id)).items), { text: 'a', images: [] })

        yield* second.threads.sendTurn(id, 'b')
        yield* stateIs(second.threads, id, 'Running')
        assert.match(calls.at(-1) ?? '', /<not_received>.*User: a\n<\/not_received> b$/s)
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'Looking.') })
        yield* snapshotIs(second.threads, id, ({ items }) => items.at(-1)?.content._tag === 'AgentMessage')
        const third = yield* cutOff(second)
        // It may have done something for this one.
        assert.isNull(unsentIn((yield* snapshot(third.threads, id)).items))
        yield* third.quit
      }),
    )

  for (const how of ['quit', 'stop'] as const)
    it.live(`takes a message for received that the agent got in a turn it had begun itself: ${how}`, () =>
      Effect.gen(function* () {
        const { calls, checked, dir, emit, launch, memory, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const first = yield* launch
        const id = yield* newThread(first.threads, dir)
        yield* chat({ emit }, first.threads, id, 'one')
        const slow = yield* Deferred.make<void>()
        memory.slow = slow
        const before = checked.length
        yield* first.threads.sendTurn(id, 'two')
        yield* Effect.repeat(Effect.sleep('5 millis'), { until: () => checked.length > before }).pipe(soon)
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'Notice', text: 'by itself' })
        yield* snapshotIs(first.threads, id, ({ items }) => JSON.stringify(items).includes('by itself'))
        memory.slow = null
        yield* Deferred.succeed(slow, undefined)
        yield* stateIs(first.threads, id, 'Running')
        yield* emit({ _tag: 'ItemUpdated', item: { ...reply('running', 'On it.'), id: ItemId.make('r2') } })
        yield* snapshotIs(first.threads, id, ({ items }) => JSON.stringify(items).includes('On it.'))

        if (how === 'quit') yield* first.quit
        else {
          yield* first.threads.interrupt(id)
          yield* emit({ _tag: 'TurnEnded', failure: null })
          yield* stateIs(first.threads, id, 'Idle')
        }
        const { threads } = how === 'quit' ? yield* launch : first
        assert.isNull(unsentIn((yield* snapshot(threads, id)).items))
        yield* threads.sendTurn(id, 'three')
        yield* stateIs(threads, id, 'Running')
        assert.strictEqual(
          calls.findLast((call) => call.startsWith('turn')),
          'turn three',
        )
      }),
    )

  it.live('takes a message for received when its turn ends well without a beginning, as after /compact', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, '/compact')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(
        (yield* snapshot(threads, id)).items.map(({ status }) => status),
        ['completed'],
      )
    }),
  )

  it.live('goes by what was chosen before when a choice can’t be saved', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, permissions, ready, sentWith } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const disk = breaking(dir)
      const settings = { ...UNSET, model: 'other' }
      disk.fail('threads')
      for (const choice of [
        threads.setPermission(id, 'full'),
        threads.configureThread(id, CLAUDE, settings),
        threads.renameThread(id, 'Mine'),
        threads.archive(id, true),
      ])
        assert.isTrue(Exit.hasDies(yield* Effect.exit(choice)))
      disk.mend()

      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(permissions, ['ask'])
      assert.deepStrictEqual(sentWith, [UNSET])
      assert.strictEqual(calls[0], 'start null')
      const db = new DatabaseSync(join(dir, 'data.db'), { readOnly: true })
      assert.deepStrictEqual(
        { ...db.prepare('SELECT permission, account, title, archived FROM threads').get() },
        { permission: 'ask', account: CODEX, title: 'a', archived: 0 },
      )
      db.close()

      const message = { text: 'b', images: [] }
      disk.fail('threads')
      assert.isTrue(Exit.hasDies(yield* Effect.exit(threads.queueMessage(id, message, 'afterTurn'))))
      disk.mend()
      yield* threads.queueMessage(id, message, 'afterTurn')
      assert.deepStrictEqual(
        (yield* threads.findThread(id)).queue.map(({ text }) => text),
        ['b'],
      )
    }),
  )

  it.live('gives threads from before accounts the account of their agent', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const project = yield* first.threads.addProject(dir)
      const other = yield* first.threads.createThread(project.id)
      yield* first.threads.configureThread(other.id, CLAUDE, UNSET)
      yield* first.quit
      const old = new DatabaseSync(join(dir, 'data.db'))
      old.exec('ALTER TABLE threads DROP COLUMN account; DROP TABLE accounts')
      old.exec(
        'ALTER TABLE threads DROP COLUMN permission; ALTER TABLE threads DROP COLUMN planning; ALTER TABLE threads DROP COLUMN context',
      )
      for (const column of ['memorySeen', 'sharedSeen', 'upTo', 'away', 'copyOf'])
        old.exec(`ALTER TABLE threads DROP COLUMN ${column}`)
      old.exec('DROP TABLE grants; DROP TABLE schedules')
      old.exec('ALTER TABLE threads DROP COLUMN worktree; ALTER TABLE threads DROP COLUMN queue')
      old.exec('ALTER TABLE projects DROP COLUMN setup')
      old.exec('DROP TABLE asides; DROP TABLE follow_ups')
      withoutWork(old)
      withoutRules(old)
      withoutUsage(old)
      withoutCare(old)
      withoutStart(old)
      for (const column of ['pinned', 'archived', 'unread', 'unreadFrom', 'asks', 'worked', 'isReview'])
        old.exec(`ALTER TABLE threads DROP COLUMN ${column}`)
      withoutSearch(old)
      old.exec('DELETE FROM effect_sql_migrations WHERE migration_id > 3')
      old.close()
      const { threads } = yield* launch
      assert.strictEqual((yield* threadOf(threads, id))?.account, CODEX)
      assert.strictEqual((yield* threadOf(threads, other.id))?.account, CLAUDE)
      // As they were before there was a choice.
      assert.strictEqual((yield* threadOf(threads, id))?.permission, 'edit')
      assert.strictEqual((yield* threadOf(threads, other.id))?.permission, 'ask')
    }),
  )
})

describe('an agent that goes to a worktree by itself', () => {
  it.live(
    'takes its chat along, with its conversation, and nothing is put back in the wrong folder',
    () =>
      Effect.gen(function* () {
        const { calls, dir: home, emit, launch, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const dir = join(realpathSync(home), 'repo')
        const tree = join(dir, '.claude', 'worktrees', 'try-it')
        mkdirSync(dir)
        const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
        const read = (folder: string) => readFileSync(join(folder, 'a.txt'), 'utf8')
        const write = (folder: string, text: string) => writeFileSync(join(folder, 'a.txt'), text)
        git('init', '-qb', 'main')
        write(dir, 'first')
        git('add', '.')
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'x')
        const first = yield* launch
        let threads = first.threads
        const id = yield* newThread(threads, dir)
        const { projectId } = yield* threads.findThread(id)
        const folder = Effect.suspend(() => threads.folderOf({ projectId, threadId: id }))
        const texts = Effect.map(
          Effect.suspend(() => snapshot(threads, id)),
          ({ items }) => items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : [])),
        )
        const turn = Effect.fnUntraced(function* (text: string, change: Effect.Effect<unknown>) {
          yield* threads.sendTurn(id, text)
          yield* stateIs(threads, id, 'Running')
          yield* emit({ _tag: 'TurnStarted' })
          yield* change
          yield* emit({ _tag: 'TurnEnded', failure: null })
          yield* stateIs(threads, id, 'Idle')
          const sent = (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')
          return sent?.id ?? assert.fail('no message')
        })
        const other = 'or are of another folder'

        const moves = yield* turn(
          'try it',
          Effect.gen(function* () {
            git('worktree', 'add', '-q', '-b', 'try-it', tree)
            // As the system may name it.
            yield* emit({ _tag: 'Moved', path: join(home, 'repo', '.claude', 'worktrees', 'try-it') })
            write(tree, 'in the worktree')
          }),
        )
        assert.deepStrictEqual((yield* threads.findThread(id)).worktree, { path: tree, base: 'main' })
        assert.deepStrictEqual(yield* texts, ['Now works in try-it.'])
        assert.notInclude(calls, 'closed')
        // It was kept as the project's folder was.
        write(dir, 'mine')
        assert.include((yield* Effect.flip(threads.previewRestore(id, moves))).message, other)
        assert.include((yield* Effect.flip(threads.restoreFiles(id, moves, []))).message, other)
        assert.deepStrictEqual([read(dir), read(tree)], ['mine', 'in the worktree'])

        const inTree = yield* turn(
          'more',
          Effect.sync(() => write(tree, 'more')),
        )
        yield* putBack(threads, id, inTree)
        assert.deepStrictEqual([read(dir), read(tree)], ['mine', 'in the worktree'])
        assert.deepStrictEqual(
          calls.filter((call) => call.startsWith('start')),
          ['start null'],
        )

        yield* first.quit
        threads = (yield* launch).threads
        assert.strictEqual(yield* folder, tree)
        yield* turn(
          'back',
          Effect.gen(function* () {
            yield* emit({ _tag: 'Moved', path: home })
            yield* emit({ _tag: 'Moved', path: tree })
            yield* emit({ _tag: 'Moved', path: dir })
          }),
        )
        assert.strictEqual(
          calls.findLast((call) => call.startsWith('start')),
          'start provider-1',
        )
        assert.strictEqual(yield* folder, dir)
        const [, outside, ...rest] = yield* texts
        assert.include(outside, `The agent now works in ${realpathSync(home)}`)
        assert.deepStrictEqual(rest, ['Back in the project folder.'])
        assert.include((yield* Effect.flip(threads.restoreFiles(id, inTree, []))).message, other)
        // Here the first message is right again.
        yield* putBack(threads, id, moves)
        assert.deepStrictEqual([read(dir), read(tree)], ['first', 'in the worktree'])

        // Another agent's conversation stays behind.
        const away = Effect.map(threads.findThread(id), ({ away }) => Object.keys(away))
        yield* threads.configureThread(id, CLAUDE, UNSET)
        yield* turn('look', Effect.void)
        assert.deepStrictEqual(yield* away, [CODEX])
        yield* turn('go', emit({ _tag: 'Moved', path: tree }))
        assert.deepStrictEqual(yield* away, [])
      }),
    60_000,
  )

  it.live(
    'keeps what it left running there when the worktree has a port, and starts anew for that once nothing is',
    () =>
      Effect.gen(function* () {
        const { calls, dir: home, emit, launch, leftRunning, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const dir = join(realpathSync(home), 'repo')
        const tree = join(dir, '.claude', 'worktrees', 'try-it')
        mkdirSync(dir)
        const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
        git('init', '-qb', 'main')
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
        git('worktree', 'add', '-q', '-b', 'try-it', tree)
        const first = yield* launch
        const id = yield* newThread(first.threads, dir)
        yield* first.quit
        const db = new DatabaseSync(join(home, 'data.db'))
        db.exec('UPDATE projects SET ports = 1')
        db.close()
        const { threads } = yield* launch
        const turn = Effect.fnUntraced(function* (...events: ReadonlyArray<ProviderEvent>) {
          yield* threads.sendTurn(id, 'a')
          yield* stateIs(threads, id, 'Running')
          for (const event of [{ _tag: 'TurnStarted' } as const, ...events]) yield* emit(event)
          yield* emit({ _tag: 'TurnEnded', failure: null })
          yield* stateIs(threads, id, 'Idle')
        })
        const starts = () => calls.filter((call) => call.startsWith('start')).length
        const tasks = [{ id: '1', name: 'pnpm dev' }]
        yield* turn({ _tag: 'Moved', path: tree }, { _tag: 'BackgroundChanged', tasks })
        leftRunning.is = true
        yield* turn()
        assert.strictEqual(starts(), 1)
        assert.deepStrictEqual((yield* threads.findThread(id)).background, tasks)
        // Codex's list is a few seconds behind that.
        leftRunning.is = false
        yield* turn()
        assert.strictEqual(starts(), 2)
        const { items } = yield* snapshot(threads, id)
        assert.isFalse(items.some(({ content }) => content._tag === 'Notice' && content.text.includes('pnpm dev')))
        assert.deepStrictEqual((yield* threads.findThread(id)).background, [])
      }),
  )

  it.live('goes on needing an answer after a turn that just failed, as after a restart', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const failing = Effect.fnUntraced(function* (failure: Failure) {
        const id = yield* newThread(first.threads, dir)
        yield* first.threads.sendTurn(id, 'one')
        yield* stateIs(first.threads, id, 'Running')
        yield* emit(ASKS)
        yield* emit({ _tag: 'TurnEnded', failure })
        yield* first.threads.workspace.pipe(
          Stream.takeUntil(({ threads }) => threads.some((it) => it.id === id && !isActive(it.state))),
          Stream.runDrain,
          soon,
        )
        return yield* first.threads.findThread(id)
      })
      const { id, state } = yield* failing({ reason: 'no' })
      assert.isNumber(askedAt(state))
      assert.isTrue(yield* first.threads.isHalted(id))
      yield* first.threads.archive(id, true)
      assert.isNull(askedAt((yield* first.threads.findThread(id)).state))
      yield* first.threads.archive(id, false)
      assert.deepStrictEqual((yield* first.threads.findThread(id)).state, state)
      // One with a way to go on is under “Stopped” for that.
      const busy = yield* failing({ reason: 'later', obstacle: { _tag: 'Busy' } })
      assert.strictEqual(busy.state._tag, 'Failed')
      yield* first.quit
      const { threads } = yield* launch
      assert.deepStrictEqual((yield* threads.findThread(id)).state, state)
    }),
  )
})

describe('going back', () => {
  it.live(
    'puts files back, tells the agent, can undo that, and forks before a message',
    () =>
      Effect.gen(function* () {
        const { calls, dir: home, emit, launch, ready } = yield* setup
        // Apart from the database.
        const dir = join(home, 'repo')
        mkdirSync(dir)
        yield* Deferred.succeed(ready, undefined)
        const file = join(dir, 'a.txt')
        const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
        git('init', '-q')
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
        const { threads } = yield* launch
        const id = yield* newThread(threads, dir)
        const turn = Effect.fnUntraced(function* (text: string, change: () => void, by?: 'followUp') {
          yield* threads.sendTurn(id, text, [], by)
          yield* stateIs(threads, id, 'Running')
          change()
          yield* emit({
            _tag: 'ItemUpdated',
            item: {
              id: ItemId.make(`re ${text}`),
              status: 'completed',
              content: { _tag: 'AgentMessage', text: 'done' },
            },
          })
          yield* emit({ _tag: 'TurnEnded', failure: null })
          yield* stateIs(threads, id, 'Idle')
        })
        yield* turn('one', () => writeFileSync(file, 'one'))
        yield* turn('two', () => writeFileSync(file, 'two'))
        const message = (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')
        if (!message) return assert.fail('no message')
        assert.deepStrictEqual((yield* threads.previewRestore(id, message.id)).changes, [
          { path: 'a.txt', kind: 'update' },
        ])
        yield* putBack(threads, id, message.id)
        assert.strictEqual(readFileSync(file, 'utf8'), 'one')
        const restored = (yield* snapshot(threads, id)).items.at(-1)
        assert.strictEqual(restored?.content._tag, 'FilesRestored')
        yield* turn('three', () => {})
        assert.match(JSON.stringify(calls.findLast((call) => call.startsWith('turn'))), /files_restored.*“two”.*a\.txt/)
        yield* turn('four', () => {})
        assert.notInclude(JSON.stringify(calls.findLast((call) => call.startsWith('turn'))), 'files_restored')
        if (restored) yield* putBack(threads, id, restored.id)
        assert.strictEqual(readFileSync(file, 'utf8'), 'two')

        // By its own words, not by those that the app puts before them for the agent.
        yield* turn(`${SET_BY_AGENT}five`, () => {}, 'followUp')
        const followUp = (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')
        if (followUp) yield* putBack(threads, id, followUp.id)
        assert.deepInclude((yield* snapshot(threads, id)).items.at(-1)?.content, { _tag: 'FilesRestored', to: 'five' })

        const worktree = { path: dir, base: null }
        yield* threads.setPermission(id, 'full')
        yield* threads.configureThread(id, CODEX, { ...UNSET, model: 'm', speed: 'fast', ultracode: true })
        const fork = yield* threads.forkThread(id, message.id)
        assert.strictEqual(fork.permission, 'ask')
        assert.deepStrictEqual(fork.settings, { ...UNSET, model: 'm' })
        const own = yield* threads.createThread(fork.projectId, { worktree })
        yield* threads.configureThread(own.id, CODEX, UNSET)
        yield* threads.sendTurn(own.id, 'there')
        yield* stateIs(threads, own.id, 'Running')
        const [there] = (yield* snapshot(threads, own.id)).items
        if (!there) return assert.fail('no message')
        const beside = yield* threads.forkThread(own.id, there.id)
        assert.deepStrictEqual(beside.worktree, worktree)
        // It has files of its own to start from.
        yield* threads.deleteThread(beside.id)
        yield* threads.deleteThread(own.id)
        const texts = (yield* snapshot(threads, fork.id)).items.map(({ content }) =>
          'text' in content ? content.text : '',
        )
        assert.include(texts, 'one')
        assert.notInclude(texts, 'two')
        const [early] = (yield* snapshot(threads, fork.id)).items
        if (!early) return assert.fail('no message')
        assert.deepStrictEqual((yield* threads.previewRestore(fork.id, early.id)).changes, [
          { path: 'a.txt', kind: 'delete' },
        ])
        yield* threads.sendTurn(fork.id, 'instead')
        yield* stateIs(threads, fork.id, 'Running')
        assert.match(calls.at(-1) ?? '', /^turn <files>\nThe files are as they are now.*instead$/s)
        yield* threads.deleteThread(fork.id)

        // The window that asked is gone: it is finished all the same.
        const count = (yield* snapshot(threads, id)).items.length
        const asking = yield* Effect.forkChild(putBack(threads, id, message.id))
        yield* stateIs(threads, id, 'Starting')
        assert.isTrue(isRestoring((yield* threads.findThread(id)).state))
        yield* Fiber.interrupt(asking)
        assert.strictEqual(readFileSync(file, 'utf8'), 'one')
        assert.lengthOf((yield* snapshot(threads, id)).items, count + 1)

        // What is sent meanwhile goes when the files are there.
        const again = yield* Effect.forkChild(putBack(threads, id, message.id))
        yield* stateIs(threads, id, 'Starting')
        yield* threads.queueMessage(id, { text: 'meanwhile', images: [] }, 'now')
        yield* Fiber.join(again)
        yield* stateIs(threads, id, 'Running')
        assert.isFalse(isRestoring((yield* threads.findThread(id)).state))
        assert.match(calls.at(-1) ?? '', /^turn .*meanwhile$/s)
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')

        yield* threads.sendTurn(id, 'busy')
        assert.include((yield* Effect.flip(threads.restoreFiles(id, message.id, []))).message, 'still working')
        // Also from another project in the same repo, as that goes back too.
        mkdirSync(join(dir, 'apps'))
        const inside = yield* newThread(threads, join(dir, 'apps'))
        const notice = yield* threads
          .sendTurn(inside, 'here')
          .pipe(
            Effect.andThen(
              snapshot(threads, inside).pipe(
                Effect.flatMap(({ items }) =>
                  Effect.fromNullishOr(items.find(({ content }) => content._tag === 'UserMessage')),
                ),
              ),
            ),
          )
        yield* threads.interrupt(inside)
        yield* stateIs(threads, inside, 'Idle')
        assert.include((yield* Effect.flip(threads.restoreFiles(inside, notice.id, []))).message, 'Wait until')
        yield* threads.deleteThread(id)
        yield* Effect.suspend(() =>
          git('for-each-ref', 'refs/hearthside') === '' ? Effect.void : Effect.fail('kept'),
        ).pipe(Effect.retry(Schedule.spaced('20 millis')), soon)
      }),
    120_000,
  )

  it.live(
    'shows what a command changed as of when it began, unless another chat was busy there meanwhile',
    () =>
      Effect.gen(function* () {
        const { dir: home, emitter, launch, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const { threads } = yield* launch
        const [dir, tree] = [join(realpathSync(home), 'repo'), join(realpathSync(home), 'tree')]
        mkdirSync(join(dir, 'apps'), { recursive: true })
        const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
        git('init', '-qb', 'main')
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'x', '--allow-empty')
        git('worktree', 'add', '-q', '-b', 'topic', tree)
        const begin = Effect.fnUntraced(function* (id: ThreadId) {
          yield* threads.sendTurn(id, 'go')
          yield* stateIs(threads, id, 'Running')
          const emit = emitter()
          yield* emit({ _tag: 'TurnStarted' })
          return emit
        })
        const [elsewhere, inside] = [yield* newThread(threads, tree), yield* newThread(threads, join(dir, 'apps'))]
        yield* begin(elsewhere)
        const beside = yield* begin(inside)
        const id = yield* newThread(threads, dir)
        const emit = yield* begin(id)
        const run = (name: string, meanwhile: Effect.Effect<unknown, unknown> = Effect.void) =>
          Effect.gen(function* () {
            const [command, content] = [ItemId.make(name), { _tag: 'Command', command: name, output: '' } as const]
            yield* emit({ _tag: 'ItemUpdated', item: { id: command, status: 'running', content } })
            yield* snapshotIs(threads, id, ({ items }) => items.some((item) => item.id === command))
            yield* Effect.sleep('20 millis')
            yield* meanwhile
            yield* emit({ _tag: 'ItemUpdated', item: { id: command, status: 'completed', content } })
            const changes = [{ path: join(dir, 'a.ts'), kind: 'update', diff: '-1\n+2' }] as const
            yield* emit({ _tag: 'CommandChanged', command, changes })
            yield* emit({ _tag: 'Notice', text: `${name} is over` })
            const isOver = ({ content }: Item) => content._tag === 'Notice' && content.text === `${name} is over`
            yield* snapshotIs(threads, id, ({ items }) => items.some(isOver))
            const { items } = yield* snapshot(threads, id)
            const ran = items.findIndex((item) => item.id === command)
            const [did, next] = items.slice(ran, ran + 2)
            return next?.content._tag === 'FileChange' ? next.at === did?.at && next.status : null
          })
        assert.isNull(yield* run('while it works'))
        const end = Effect.andThen(beside({ _tag: 'TurnEnded', failure: null }), stateIs(threads, inside, 'Idle'))
        assert.isNull(yield* run('it ended since', end))
        assert.strictEqual(yield* run('long after'), 'completed')
      }),
    60_000,
  )

  it.live('sends your own message before “Continue at …” when the agent has woken by itself', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready, steering } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const limited = () => {
        const obstacle = { _tag: 'Limit', limit: null, resetsAt: Date.now() + 3_600_000 } as const
        return { _tag: 'TurnEnded', failure: { reason: 'Used up', obstacle } } as const
      }
      /** The agent wakes while the chat waits for its limit. */
      const woken = Effect.gen(function* () {
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'first')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit(limited())
        yield* stateIs(threads, id, 'Failed')
        yield* threads.continueAfterLimit(id)
        yield* emit({ _tag: 'TurnStarted' })
        yield* stateIs(threads, id, 'Running')
        calls.length = 0
        return id
      })
      const mine = { text: 'mine', images: [] }
      const queueOf = (id: ThreadId) =>
        Effect.map(threads.findThread(id), ({ queue }) =>
          queue.map(({ at, text }) => (at === undefined ? text : 'timed')),
        )
      const end = { _tag: 'TurnEnded', failure: null } as const

      const queued = yield* woken
      yield* threads.queueMessage(queued, mine, 'afterTurn')
      yield* emit(end)
      yield* callIs(calls, 'turn mine')
      assert.deepStrictEqual(calls, ['turn mine'])
      assert.deepStrictEqual(yield* queueOf(queued), [])

      const takenBack = yield* woken
      yield* threads.queueMessage(takenBack, mine, 'afterTurn')
      const [, last] = (yield* threads.findThread(takenBack)).queue
      if (!last) return assert.fail('not queued')
      yield* threads.unqueueMessage(takenBack, last.id)
      yield* emit(end)
      yield* stateIs(threads, takenBack, 'Idle')
      assert.deepStrictEqual(calls, [])
      assert.deepStrictEqual(yield* queueOf(takenBack), ['timed'])

      const again = yield* woken
      yield* threads.queueMessage(again, mine, 'afterTurn')
      yield* emit(limited())
      yield* stateIs(threads, again, 'Failed')
      assert.deepStrictEqual(calls, [])
      assert.deepStrictEqual(yield* queueOf(again), ['timed', 'mine'])

      steering.works = true
      const joined = yield* woken
      yield* threads.queueMessage(joined, mine, 'now')
      const now = (yield* threads.findThread(joined)).queue.find(({ at }) => at === undefined)
      if (!now) return assert.fail('not queued')
      yield* emit({ _tag: 'Steered', id: now.id })
      yield* emit(end)
      yield* stateIs(threads, joined, 'Idle')
      assert.deepStrictEqual(calls, ['steer mine'])
      assert.deepStrictEqual(yield* queueOf(joined), [])
    }),
  )

  it.live('sends nothing before the files are back, and keeps what was sent when they can’t be', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready, tools } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const file = join(dir, 'a.txt')
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      writeFileSync(file, 'one')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const [message] = (yield* snapshot(threads, id)).items
      if (!message) return assert.fail('no message')
      /** Puts the files back with a git that waits until `text` was sent. */
      const restoreDuring = Effect.fnUntraced(function* (text: string) {
        const { changes } = yield* threads.previewRestore(id, message.id)
        const held = yield* Deferred.make<void>()
        tools.held = held
        const asking = yield* Effect.forkChild(Effect.exit(threads.restoreFiles(id, message.id, changes)))
        yield* stateIs(threads, id, 'Starting')
        assert.include((yield* Effect.flip(threads.sendTurn(id, text))).message, 'still working')
        yield* threads.queueMessage(id, { text, images: [] }, 'now')
        assert.notInclude(calls.join(), text)
        assert.isTrue(existsSync(file))
        tools.held = null
        yield* Deferred.succeed(held, undefined)
        return yield* Fiber.join(asking)
      })

      assert.isTrue(Exit.isSuccess(yield* restoreDuring('meanwhile')))
      assert.isFalse(existsSync(file))
      yield* stateIs(threads, id, 'Running')
      assert.match(calls.at(-1) ?? '', /^turn .*meanwhile$/s)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')

      writeFileSync(file, 'two')
      const other = yield* newThread(threads, dir)
      yield* threads.sendTurn(other, 'here')
      yield* stateIs(threads, other, 'Running')
      assert.include(JSON.stringify(yield* restoreDuring('waits')), 'Wait until “here” is done')
      const { queue, state } = yield* threads.findThread(id)
      assert.deepStrictEqual(state, { _tag: 'Idle' })
      assert.deepStrictEqual(
        queue.map(({ text }) => text),
        ['waits'],
      )
      assert.strictEqual(readFileSync(file, 'utf8'), 'two')
      assert.notInclude(calls.join(), 'waits')
    }),
  )

  it.live('says which files elsewhere it does not put back, and tells the agent', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready } = yield* setup
      const repo = join(home, 'repo')
      const dir = join(repo, 'app')
      mkdirSync(dir, { recursive: true })
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: repo })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      // Nothing is written there, only said to be.
      const at = (name: string) => join(homedir(), 'no such folder', name)
      const turn = Effect.fnUntraced(function* (text: string, paths: ReadonlyArray<string>) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        for (const path of paths) if (path.startsWith(repo)) writeFileSync(path, text)
        yield* emit({
          _tag: 'CallEnded',
          call: { _tag: 'Edit', files: paths.map((path) => ({ path })), step: ItemId.make(text) },
        })
        yield* Effect.sleep('300 millis')
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
        return (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')?.id
      })
      yield* turn('one', [at('early.ts')])
      const two = yield* turn('two', [join(repo, 'a.txt'), at('price.ts'), join(tmpdir(), 'passing.ts')])
      const three = yield* turn('three', [at('price.ts'), at('tax.ts')])
      if (!two || !three) return assert.fail('no message')
      assert.deepStrictEqual(yield* threads.previewRestore(id, two), {
        changes: [{ path: 'a.txt', kind: 'delete' }],
        stays: [],
        elsewhere: [at('price.ts'), at('tax.ts')],
      })
      assert.deepStrictEqual(yield* threads.previewRestore(id, three), {
        changes: [],
        stays: [],
        elsewhere: [at('price.ts'), at('tax.ts')],
      })
      yield* putBack(threads, id, two)
      assert.isFalse(existsSync(join(repo, 'a.txt')))
      const restored = (yield* snapshot(threads, id)).items.at(-1)
      assert.deepInclude(restored?.content, { _tag: 'FilesRestored', elsewhere: [at('price.ts'), at('tax.ts')] })
      yield* threads.sendTurn(id, 'four')
      yield* stateIs(threads, id, 'Running')
      const told = calls.findLast((call) => call.startsWith('turn')) ?? ''
      assert.include(
        told,
        `Changed by that: a.txt. Not put back, as outside this repo: ${at('price.ts')}, ${at('tax.ts')}`,
      )
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      if (restored) assert.deepStrictEqual((yield* threads.previewRestore(id, restored.id)).elsewhere, [])
    }),
  )

  it.live('keeps a chat away that was put away while its files are put back', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready, tools } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const file = join(dir, 'a.txt')
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      writeFileSync(file, 'one')
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const [message] = (yield* snapshot(threads, id)).items
      if (!message) return assert.fail('no message')

      const { changes } = yield* threads.previewRestore(id, message.id)
      const held = yield* Deferred.make<void>()
      tools.held = held
      const asking = yield* Effect.forkChild(Effect.exit(threads.restoreFiles(id, message.id, changes)))
      yield* stateIs(threads, id, 'Starting')
      yield* threads.queueMessage(id, { text: 'waits', images: [] }, 'now')
      yield* threads.archive(id, true)
      // Back again too early: it still has to wait for the files.
      yield* threads.archive(id, false)
      assert.include((yield* Effect.flip(threads.sendTurn(id, 'early'))).message, 'still working')
      yield* threads.archive(id, true)
      tools.held = null
      yield* Deferred.succeed(held, undefined)
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(asking)))
      assert.isFalse(existsSync(file))
      const { archived, queue, state } = yield* threads.findThread(id)
      assert.isTrue(archived)
      assert.deepStrictEqual(state, { _tag: 'Idle' })
      assert.deepStrictEqual(
        queue.map(({ text }) => text),
        ['waits'],
      )
      assert.notInclude(calls.join(), 'waits')
    }),
  )

  it.live('needs nobody for a question once it was put away while its files are put back', () =>
    Effect.gen(function* () {
      const { dir: home, emit, launch, ready, tools } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      writeFileSync(join(dir, 'a.txt'), 'one')
      yield* emit(ASKS)
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      const [message] = (yield* snapshot(threads, id)).items
      if (!message) return assert.fail('no message')
      const { state: asking } = yield* threads.findThread(id)
      assert.isNumber(askedAt(asking))
      const stateAfter = Effect.fnUntraced(function* (archived: boolean) {
        const { changes } = yield* threads.previewRestore(id, message.id)
        const held = yield* Deferred.make<void>()
        tools.held = held
        const restoring = yield* Effect.forkChild(threads.restoreFiles(id, message.id, changes))
        yield* stateIs(threads, id, 'Starting')
        yield* threads.archive(id, archived)
        tools.held = null
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(restoring)
        return (yield* threads.findThread(id)).state
      })
      assert.deepStrictEqual(yield* stateAfter(true), { _tag: 'Idle' })
      writeFileSync(join(dir, 'a.txt'), 'two')
      assert.deepStrictEqual(yield* stateAfter(false), asking)
    }),
  )

  it.live('keeps to what the agent does when it wakes while files are put back', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready, steering, taking, tools } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const file = join(dir, 'a.txt')
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const end = { _tag: 'TurnEnded', failure: null } as const
      const wake = (id: ThreadId) =>
        Effect.andThen(emit({ _tag: 'TurnStarted' }), Effect.andThen(stateIs(threads, id, 'Running'), Effect.void))
      const send = (id: ThreadId) => threads.queueMessage(id, { text: 'meanwhile', images: [] }, 'afterTurn')
      /** Does that while the files of a new chat are put back. */
      const during = Effect.fnUntraced(function* (
        meanwhile: (id: ThreadId) => Effect.Effect<unknown, unknown>,
        isStopped = false,
      ) {
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'one')
        yield* stateIs(threads, id, 'Running')
        writeFileSync(file, 'one')
        yield* emit({ _tag: 'TurnStarted' })
        if (isStopped) yield* threads.interrupt(id)
        yield* emit(end)
        yield* stateIs(threads, id, 'Idle')
        const [message] = (yield* snapshot(threads, id)).items
        if (!message) return assert.fail('no message')
        const { changes } = yield* threads.previewRestore(id, message.id)
        const held = yield* Deferred.make<void>()
        tools.held = held
        const asking = yield* Effect.forkChild(threads.restoreFiles(id, message.id, changes))
        yield* stateIs(threads, id, 'Starting')
        calls.length = 0
        yield* meanwhile(id)
        tools.held = null
        yield* Deferred.succeed(held, undefined)
        yield* Fiber.join(asking)
        assert.isFalse(existsSync(file))
        return id
      })
      const now = (id: ThreadId) =>
        Effect.map(threads.findThread(id), ({ queue, state }) => [state._tag, ...queue.map(({ text }) => text)])
      const sent = /^turn .*meanwhile$/s

      const woke = yield* during(wake)
      assert.deepStrictEqual(yield* now(woke), ['Running'])
      yield* emit(end)
      yield* stateIs(threads, woke, 'Idle')

      const waits = yield* during((id) => Effect.andThen(send(id), wake(id)))
      assert.deepStrictEqual(yield* now(waits), ['Running', 'meanwhile'])
      assert.deepStrictEqual(calls, [])
      yield* emit(end)
      yield* stateIs(threads, waits, 'Starting')
      yield* stateIs(threads, waits, 'Running')
      assert.lengthOf(calls, 1)
      assert.match(calls[0] ?? '', sent)
      yield* emit(end)
      yield* stateIs(threads, waits, 'Idle')

      // One that is to go at once ends the woken turn, though only when the files are back.
      const urgent = yield* during((id) =>
        Effect.gen(function* () {
          yield* threads.queueMessage(id, { text: 'meanwhile', images: [] }, 'now')
          yield* wake(id)
          assert.deepStrictEqual(calls, [])
        }),
      )
      assert.deepStrictEqual(calls, ['interrupt'])
      yield* emit(end)
      yield* stateIs(threads, urgent, 'Starting')
      yield* stateIs(threads, urgent, 'Running')
      assert.deepStrictEqual(yield* now(urgent), ['Running'])
      assert.lengthOf(calls, 2)
      assert.match(calls[1] ?? '', sent)
      yield* emit(end)
      yield* stateIs(threads, urgent, 'Idle')

      // Sent after the agent woke, it has stopped that turn already: only one that it begins tells of the files.
      steering.works = true
      const joined = yield* during((id) =>
        Effect.andThen(wake(id), threads.queueMessage(id, { text: 'meanwhile', images: [] }, 'now')),
      )
      assert.deepStrictEqual(calls, ['interrupt'])
      yield* emit(end)
      yield* stateIs(threads, joined, 'Starting')
      yield* stateIs(threads, joined, 'Running')
      assert.lengthOf(calls, 2)
      assert.match(calls[1] ?? '', /^turn .*<files_restored>.*meanwhile$/s)
      yield* emit(end)
      yield* stateIs(threads, joined, 'Idle')

      /** The woken turn ends, and the chat still has to wait for the files. */
      const endEarly = Effect.fnUntraced(function* (id: ThreadId) {
        yield* emit(end)
        yield* Effect.map(threads.findThread(id), ({ state }) => isRestoring(state)).pipe(
          Effect.repeat({ until: (is) => is }),
          soon,
        )
        assert.include((yield* Effect.flip(threads.sendTurn(id, 'early'))).message, 'still working')
        assert.notMatch(calls.join(), /turn/)
        assert.isTrue(existsSync(file))
      })
      // One that is to go at once waits for the files too.
      const early = yield* during((id) =>
        Effect.gen(function* () {
          yield* threads.queueMessage(id, { text: 'meanwhile', images: [] }, 'now')
          yield* wake(id)
          yield* endEarly(id)
        }),
      )
      yield* stateIs(threads, early, 'Running')
      assert.deepStrictEqual(yield* now(early), ['Running'])
      assert.lengthOf(calls, 1)
      assert.match(calls[0] ?? '', sent)
      yield* emit(end)
      yield* stateIs(threads, early, 'Idle')

      // Also in a chat that was stopped before: the user has sent something since.
      for (const isStopped of [false, true]) {
        const over = yield* during(
          (id) =>
            Effect.gen(function* () {
              yield* send(id)
              yield* wake(id)
              yield* endEarly(id)
            }),
          isStopped,
        )
        yield* stateIs(threads, over, 'Running')
        assert.deepStrictEqual(yield* now(over), ['Running'])
        assert.lengthOf(calls, 1)
        assert.match(calls[0] ?? '', sent)
        yield* emit(end)
        yield* stateIs(threads, over, 'Idle')
      }

      // Put away while the agent still gets ready for it, it is a turn like any other.
      const slow = yield* Deferred.make<void, ProviderError>()
      const starting = yield* during((id) =>
        Effect.gen(function* () {
          yield* send(id)
          taking.slow = slow
        }),
      )
      yield* Effect.suspend(() => (calls.length > 0 ? Effect.void : Effect.fail('not yet'))).pipe(
        Effect.retry(Schedule.spaced('5 millis')),
        soon,
      )
      yield* threads.archive(starting, true)
      assert.deepStrictEqual(yield* now(starting), ['Failed'])

      // After Stop it waits for the user, before the agent woke or after.
      const stopped = yield* during((id) =>
        Effect.gen(function* () {
          yield* send(id)
          yield* threads.interrupt(id)
          yield* wake(id)
        }),
      )
      yield* emit(end)
      yield* stateIs(threads, stopped, 'Idle')
      assert.deepStrictEqual(yield* now(stopped), ['Idle', 'meanwhile'])
      for (const isStopped of [false, true]) {
        const stoppedLater = yield* during(
          (id) =>
            Effect.gen(function* () {
              yield* send(id)
              yield* wake(id)
              yield* threads.interrupt(id)
              yield* endEarly(id)
            }),
          isStopped,
        )
        assert.deepStrictEqual(yield* now(stoppedLater), ['Idle', 'meanwhile'])
      }

      const away = yield* during((id) =>
        Effect.gen(function* () {
          yield* send(id)
          yield* wake(id)
          yield* threads.archive(id, true)
        }),
      )
      assert.deepStrictEqual(yield* now(away), ['Failed', 'meanwhile'])
      assert.isTrue((yield* threads.findThread(away)).archived)
      assert.notMatch(calls.join(), /turn/)
    }),
  )

  it.live('forgets the copies for undo of deleted chats once their folder is back', () =>
    Effect.gen(function* () {
      const { dir: home, launch } = yield* setup
      const [shop, away, store] = [join(home, 'shop'), join(home, 'away'), join(home, 'store')]
      mkdirSync(shop)
      const git = (cwd: string, ...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd, encoding: 'utf8' })
      git(shop, 'init', '-q')
      git(shop, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'x', '--allow-empty')
      const first = yield* launch
      const [moved, deleted, stays] = [
        yield* newThread(first.threads, shop),
        yield* newThread(first.threads, shop),
        yield* newThread(first.threads, shop),
      ]
      for (const id of [moved, deleted, stays]) git(shop, 'update-ref', `refs/hearthside/${id}/00`, 'HEAD')
      const areLeft = (cwd: string, ids: ReadonlyArray<string>) =>
        Effect.suspend(() => {
          const refs = git(cwd, 'for-each-ref', '--format=%(refname)', 'refs/hearthside').split('\n').filter(Boolean)
          const kept = ids.map((id) => `refs/hearthside/${id}/00`)
          return refs.toSorted().join() === kept.toSorted().join() ? Effect.void : Effect.fail(refs)
        }).pipe(Effect.retry(Schedule.spaced('20 millis')), soon)

      renameSync(shop, away)
      yield* first.threads.deleteThread(moved)
      renameSync(away, store)
      const { projectId } = yield* first.threads.findThread(stays)
      yield* first.threads.moveProject(projectId, store)
      yield* areLeft(store, [deleted, stays])

      renameSync(store, away)
      yield* first.threads.deleteThread(deleted)
      yield* first.quit
      // As if it was cut off between writing down the other one and deleting it.
      const db = new DatabaseSync(join(home, 'data.db'))
      const listed = db.prepare("SELECT value FROM settings WHERE key = 'forgotten'")
      const list = JSON.parse(String(listed.get()?.value))
      assert.lengthOf(list, 1)
      db.prepare("UPDATE settings SET value = ? WHERE key = 'forgotten'").run(JSON.stringify([...list, [stays, store]]))
      yield* (yield* launch).quit
      renameSync(away, store)
      const second = yield* launch
      yield* areLeft(store, [stays])

      renameSync(store, away)
      yield* second.threads.deleteProject(projectId)
      yield* second.quit
      renameSync(away, store)
      const third = yield* launch
      yield* areLeft(store, [])
      yield* Effect.suspend(() => (listed.get()?.value === '[]' ? Effect.void : Effect.fail('listed'))).pipe(
        Effect.retry(Schedule.spaced('20 millis')),
        soon,
      )
      db.close()
      yield* third.quit
    }),
  )

  it.live.skipIf(process.getuid?.() === 0)('says why there is no undo, and again only after it worked in between', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const file = join(dir, 'z.txt')
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      writeFileSync(file, 'one')
      git('init', '-q')
      git('add', '.')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'x')
      writeFileSync(file, 'other')
      chmodSync(file, 0)
      // Git warns about this one first.
      git('config', 'core.autocrlf', 'input')
      writeFileSync(join(dir, 'Before.txt'), 'one\r\n')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      for (const text of ['one', 'two', 'three', 'four']) {
        chmodSync(file, text === 'three' ? 0o644 : 0)
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      }
      assert.strictEqual(calls.at(-1), 'turn four')
      const said = (yield* snapshot(threads, id)).items.flatMap(({ content }) =>
        'text' in content ? [content.text] : [],
      )
      const why = said[1] ?? ''
      assert.match(why, /^No undo for this message: .*"z.txt".*Permission denied$/)
      assert.deepStrictEqual(said, ['one', why, 'two', 'three', 'four', why])
    }),
  )

  it.live('says what a git command threw away, brings back just that, and tells the agent', () =>
    Effect.gen(function* () {
      const { around, calls, dir: home, emit, launch, ready, tools } = yield* setup
      const dir = join(home, 'repo')
      for (const folder of ['docs', 'src']) mkdirSync(join(dir, folder), { recursive: true })
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      const [report, cart] = [join(dir, 'docs/report.md'), join(dir, 'src/cart.ts')]
      const read = () => [report, cart].map((path) => readFileSync(path, 'utf8'))
      for (const path of [report, cart]) writeFileSync(path, 'old')
      git('init', '-q')
      git('add', '-A')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'x')
      const { quit, threads } = yield* launch.pipe(Effect.provideService(UndoPatience, '1 day'))
      const id = yield* newThread(threads, dir)
      const begin = Effect.andThen(threads.sendTurn(id, 'go'), stateIs(threads, id, 'Running'))
      const end = Effect.suspend(() =>
        Effect.andThen(emit({ _tag: 'TurnEnded', failure: null }), stateIs(threads, id, 'Idle')),
      )
      yield* begin
      const before = (command: string) =>
        Effect.suspend(() => around.command?.(command) ?? Effect.die('no agent waits for it'))

      writeFileSync(report, 'mine')
      assert.isNull(yield* before('git status'))
      const command = 'git restore docs/'
      const after = yield* before(command)
      git('restore', 'docs/')
      yield* after ?? Effect.void
      const line = (yield* snapshot(threads, id)).items.at(-1)
      assert.deepStrictEqual(line?.content, { _tag: 'ThrownAway', command, paths: ['docs/report.md'] })
      assert.isNull((yield* threads.findThread(id)).unread)
      if (!line) return
      writeFileSync(cart, 'edited')
      assert.include((yield* Effect.flip(threads.restoreFiles(id, line.id, []))).message, 'still working')
      yield* end
      yield* putBack(threads, id, line.id)
      assert.deepStrictEqual(read(), ['mine', 'edited'])
      const restored = (yield* snapshot(threads, id)).items.at(-1)
      assert.deepInclude(restored?.content, { _tag: 'FilesRestored', to: command, thrownAway: true })
      yield* begin
      const told = calls.findLast((call) => call.startsWith('turn')) ?? ''
      assert.match(told, /files_restored.*\n.*these files back as they were before the command “git restore docs\/”/)
      yield* end
      if (restored) yield* putBack(threads, id, restored.id)
      assert.deepStrictEqual(read(), ['old', 'edited'])
      yield* quit

      // One that hangs doesn't hold up the command for long.
      const later = yield* launch.pipe(Effect.provideService(UndoPatience, '100 millis'))
      yield* later.threads.sendTurn(id, 'go on')
      yield* stateIs(later.threads, id, 'Running')
      tools.held = yield* Deferred.make<void>()
      assert.isNull(yield* before(command))
      yield* Deferred.succeed(tools.held, undefined)
      yield* later.quit
    }),
  )

  it.live('says once which new files undo leaves out, and again when they are others', () =>
    Effect.gen(function* () {
      const { dir: home, emit, launch, ready } = yield* setup
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const add = (name: string) => {
        writeFileSync(join(dir, name), '')
        truncateSync(join(dir, name), 10 * 1024 * 1024)
      }
      for (let index = 10; index < 21; index++) add(`${index}.bin`)
      const { threads } = yield* launch.pipe(Effect.provideService(UndoPatience, '1 day'))
      const id = yield* newThread(threads, dir)
      for (const text of ['one', 'two', 'three', 'four', 'five']) {
        if (text === 'three') for (const name of ['21.bin', '22.bin', '23.bin']) add(name)
        if (text === 'four') for (const name of ['10', '11', '12', '13']) rmSync(join(dir, `${name}.bin`))
        if (text === 'five') add('10.bin')
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      }
      const said = (yield* snapshot(threads, id)).items.flatMap(({ content }) =>
        'text' in content ? [content.text] : [],
      )
      const notice = (names: string) =>
        `New files add up to over 100 MB, so undo leaves out the largest: ${names}. Ignore them in git if they don’t belong in it.`
      const [once, more] = [notice('10.bin'), notice('10.bin, 11.bin, 12.bin and 1 more')]
      assert.deepStrictEqual(said, ['one', once, 'two', 'three', more, 'four', 'five', once])
    }),
  )
})

describe('Accounts', () => {
  it.live('asks the agent that ran last on the account for its usage, and starts one only when that can’t tell', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, plan, readings, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      assert.deepStrictEqual(yield* threads.usage(CLAUDE), [])
      assert.deepStrictEqual(readings, ['claude usage'])
      readings.length = 0

      const limit = { period: 'Week', model: null, percent: 12, resetsAt: null }
      let answer: Effect.Effect<PlanUse, ProviderError> = Effect.succeed({ limits: [limit], allowed: true })
      plan.told = Effect.suspend(() => answer)
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(yield* threads.usage(CLAUDE), [limit])
      assert.deepStrictEqual(readings, [])
      // Not one of another account.
      assert.deepStrictEqual(yield* threads.usage(CODEX), [])
      assert.deepStrictEqual(readings, ['usage'])
      answer = Effect.fail(new ProviderError({ message: 'no' }))
      assert.deepStrictEqual(yield* threads.usage(CLAUDE), [])
      assert.deepStrictEqual(readings, ['usage', 'claude usage'])
      answer = Effect.succeed({ limits: [limit], allowed: true })

      // The one that used it last, as only that one is sure to know.
      const other = { ...limit, percent: 13 }
      plan.told = Effect.succeed({ limits: [other], allowed: true })
      const { projectId } = (yield* threadOf(threads, id)) ?? assert.fail()
      const second = yield* threads.createThread(projectId)
      yield* threads.sendTurn(second.id, 'b')
      yield* stateIs(threads, second.id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, second.id, 'Idle')
      assert.deepStrictEqual(yield* threads.usage(CLAUDE), [other])
    }),
  )

  const accountsOf = (threads: Service) =>
    Stream.runHead(threads.workspace).pipe(Effect.map((workspace) => Option.getOrThrow(workspace).accounts))
  const threadOf = (threads: Service, id: ThreadId) =>
    Stream.runHead(threads.workspace).pipe(
      Effect.map((workspace) => Option.getOrThrow(workspace).threads.find((thread) => thread.id === id)),
    )
  const messageOf = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.flip(effect), (error) => error.message)
  /** Has the agent answer once, so that there is a conversation. */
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

  it.live('allows a second account per agent, with a name of its own, for good', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const added = yield* first.accounts.add('claude')
      assert.deepStrictEqual(
        (yield* accountsOf(first.threads)).map(({ kind, name, provider }) => [provider, kind, name]),
        [
          ['codex', 'own', 'Personal'],
          ['claude', 'own', 'Personal'],
          ['local', 'added', 'This computer'],
          ['claude', 'added', 'Work'],
        ],
      )
      assert.include(yield* messageOf(first.accounts.add('claude')), 'two accounts')
      assert.include(yield* messageOf(first.accounts.rename(added.id, ' personal')), 'already')
      assert.include(yield* messageOf(first.accounts.rename(added.id, ' ')), 'empty')
      yield* first.accounts.rename(added.id, ' Acme ')
      yield* first.accounts.rename(CLAUDE, 'Work')
      yield* first.quit
      const { accounts, threads } = yield* launch
      assert.deepStrictEqual(
        (yield* accountsOf(threads)).map(({ name }) => name),
        ['Personal', 'Work', 'This computer', 'Acme'],
      )
      assert.strictEqual((yield* accounts.add('codex')).name, 'Work')
      assert.isFalse(existsSync(join(dir, 'accounts', CLAUDE)))
    }),
  )

  it.live('runs each account in its own folder, and never resumes the conversation of another', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('codex')
      const id = yield* newThread(threads, dir)
      yield* chat(rest, threads, id, 'a')
      assert.strictEqual((yield* threadOf(threads, id))?.providerThreadOf, CODEX)
      yield* threads.configureThread(id, work, UNSET)
      yield* chat(rest, threads, id, 'b')
      assert.strictEqual((yield* threadOf(threads, id))?.providerThreadOf, work)
      const project = yield* threads.addProject(dir)
      yield* threads.listModels(project.id, CODEX)
      yield* threads.listModels(project.id, work)
      assert.deepStrictEqual(
        calls.filter((call) => /start|models/.test(call)),
        ['start null', `in ${work} start null`, 'models true', `in ${work} models true`],
      )
      const { items } = yield* snapshot(threads, id)
      const [notice] = items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
      assert.include(notice, 'Codex · Work takes over.')
      assert.match(
        calls.findLast((call) => call.startsWith('turn')) ?? '',
        /^turn <earlier_conversation>\nYou \(“Codex” below\) worked on this.*User: a\n\nCodex: re: a/s,
      )
    }),
  )

  it.live('says so when another agent only gets a part of a long chat', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* chat(rest, threads, id, 'the goal')
      yield* chat(rest, threads, id, 'x'.repeat(40_000))
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* chat(rest, threads, id, 'b')
      const { items } = yield* snapshot(threads, id)
      const notices = items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
      assert.deepStrictEqual(notices.slice(1), ['It gets your first message and the latest ones, not all in between.'])
      assert.match(calls.findLast((call) => call.startsWith('turn')) ?? '', /User: the goal\n\n\[…\]\nx/)
    }),
  )

  /** A chat that Codex began and Claude went on with. */
  const passedOn = Effect.fnUntraced(function* () {
    const all = yield* setup
    const { calls, conversation, dir, launch, ready, ...rest } = all
    yield* Deferred.succeed(ready, undefined)
    const first = yield* launch
    const app = { ...first }
    const id = yield* newThread(first.threads, dir)
    const say = (text: string) => chat(rest, app.threads, id, text)
    const pick = (account: AccountId, name: string) => {
      conversation.id = name
      return app.threads.configureThread(id, account, UNSET)
    }
    yield* say('one')
    yield* rest.emit({ _tag: 'ContextUsed', context: { used: 5, size: 10 } })
    yield* first.threads.workspace.pipe(
      Stream.takeUntil((w) => w.threads.some((thread) => thread.id === id && thread.context !== null)),
      Stream.runDrain,
      soon,
    )
    yield* pick(CLAUDE, 'claude-1')
    yield* say('two')
    yield* pick(CODEX, 'provider-1')
    return {
      ...all,
      app,
      id,
      say,
      pick,
      again: Effect.suspend(() => app.quit).pipe(
        Effect.andThen(launch),
        Effect.map((next) => void Object.assign(app, next)),
      ),
      starts: () => calls.filter((call) => call.includes('start')),
      last: () => calls.findLast((call) => call.startsWith('turn')) ?? '',
      notices: Effect.suspend(() => snapshot(app.threads, id)).pipe(
        Effect.map(({ items }) => items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))),
      ),
      thread: Effect.suspend(() => threadOf(app.threads, id)),
    }
  })

  it.live('takes an agent back to its own conversation, and tells it only what was done meanwhile', () =>
    Effect.gen(function* () {
      const { again, last, notices, pick, say, starts, thread } = yield* passedOn()
      assert.deepStrictEqual(Object.keys((yield* thread)?.away ?? {}), [CODEX])
      yield* say('three')
      assert.deepStrictEqual(starts(), ['start null', 'claude start null', 'start provider-1'])
      assert.match(
        last(),
        /^turn <earlier_conversation>\nWhile you were away, Claude went on with this chat:\n\nUser: two\n\nClaude: re: two\n<.*three$/s,
      )
      assert.include((yield* notices).at(-1), 'Codex goes on. It gets what was done meanwhile')
      assert.deepStrictEqual((yield* thread)?.context, { used: 5, size: 10 })
      yield* say('four')
      assert.strictEqual(last(), 'turn four')

      yield* pick(CLAUDE, 'claude-1')
      yield* again
      yield* say('five')
      assert.strictEqual(starts().at(-1), 'claude start claude-1')
      assert.match(last(), /:\n\nUser: three\n\n\w+: re: three\n\nUser: four\n\n\w+: re: four\n<.*five$/s)
    }),
  )

  /** A chat with the messages one, two and three, and what begins with `message` in a copy of it. */
  const copied = Effect.fnUntraced(function* (message = 'two') {
    const all = yield* setup
    const { calls, conversation, dir, launch, ready, ...rest } = all
    yield* Deferred.succeed(ready, undefined)
    const app = { ...(yield* launch) }
    const from = yield* newThread(app.threads, dir)
    for (const text of ['one', 'two', 'three']) yield* chat(rest, app.threads, from, text)
    const fork = Effect.fnUntraced(function* (id: ThreadId, message: string) {
      const { items } = yield* snapshot(app.threads, id)
      const at = items.find(({ content }) => content._tag === 'UserMessage' && content.text === message)
      return (yield* app.threads.forkThread(id, at?.id ?? assert.fail())).id
    })
    const id = yield* fork(from, message)
    conversation.id = 'copied'
    calls.length = 0
    return {
      ...all,
      app,
      from,
      id,
      fork,
      say: (text: string) => chat(rest, app.threads, id, text),
      again: Effect.suspend(() => app.quit).pipe(
        Effect.andThen(launch),
        Effect.map((next) => void Object.assign(app, next)),
      ),
      did: () =>
        calls.filter((call) => /copy|start|turn/.test(call)).map((call) => call.replace(/copy (\S+) \S+/, 'copy $1')),
      texts: Effect.suspend(() => snapshot(app.threads, id)).pipe(
        Effect.map(({ items }) => items.flatMap(({ content }) => ('text' in content ? [content.text] : []))),
      ),
    }
  })
  const AS_NOW = '<files>\nThe files are as they are now, and may have changes from after this point.\n</files>'

  it.live('has the agent copy its own conversation for a chat from an earlier message', () =>
    Effect.gen(function* () {
      const { again, app, calls, did, dir, fork, from, id, memory, say, texts } = yield* copied()
      const { items } = yield* snapshot(app.threads, from)
      // Nothing is copied before there is a message, so the user may still choose another agent or folder.
      assert.deepStrictEqual(did(), [])
      assert.isNull((yield* threadOf(app.threads, id))?.providerThreadOf)
      yield* again
      memory.changed = 1
      yield* say('instead')
      const two = items.find(({ content }) => content._tag === 'UserMessage' && content.text === 'two')
      assert.strictEqual(
        calls.find((call) => call.startsWith('copy')),
        `copy provider-1 ${two?.id} two ${realpathSync(dir)}`,
      )
      // What it knew of the shared files is of a later time.
      assert.isNull(memory.seen)
      assert.deepStrictEqual(did(), [
        `copy provider-1 two ${realpathSync(dir)}`,
        'start copied',
        `turn ${AS_NOW} news 1 instead`,
      ])
      assert.deepStrictEqual(yield* texts, ['one', 're: one', 'instead', 're: instead'])
      yield* say('and')
      yield* again
      yield* say('more')
      assert.deepStrictEqual(did().slice(3), ['turn and', 'start copied', 'turn more'])
      // The copy can be copied, but not from before anything was said in it.
      const next = yield* fork(id, 'more')
      assert.isNotNull(next)
      yield* app.threads.sendTurn(next, 'again')
      yield* stateIs(app.threads, next, 'Running')
      assert.include(did(), `copy copied more ${realpathSync(dir)}`)
    }),
  )

  it.live('copies from the first chat for a chat from a copy that was sent nothing', () =>
    Effect.gen(function* () {
      const { app, did, dir, fork, id } = yield* copied('three')
      const next = yield* fork(id, 'two')
      yield* app.threads.sendTurn(next, 'instead')
      yield* stateIs(app.threads, next, 'Running')
      assert.deepStrictEqual(did(), [
        `copy provider-1 two ${realpathSync(dir)}`,
        'start copied',
        `turn ${AS_NOW} news 0 instead`,
      ])
    }),
  )

  it.live('hands a copied chat over where the agent’s conversation can’t be copied', () =>
    Effect.gen(function* () {
      const handedOver = /^(claude )?turn <earlier_conversation>\n.*User: one\n\nCodex: re: one\n.*<files>.*instead$/s
      const refused = yield* copied()
      refused.copying.fails = true
      yield* refused.say('instead')
      assert.deepStrictEqual(
        refused
          .did()
          .slice(0, 2)
          .map((call) => call.split(' ')[0]),
        ['copy', 'start'],
      )
      assert.match(refused.did().at(-1) ?? '', handedOver)
      assert.include((yield* refused.texts).join(), 'Codex takes over.')

      const other = yield* copied()
      yield* other.app.threads.configureThread(other.id, CLAUDE, UNSET)
      yield* other.say('instead')
      const apart = yield* copied()
      const path = join(apart.dir, 'apart')
      mkdirSync(path)
      yield* apart.app.threads.moveThread(apart.id, { path, base: null })
      yield* apart.say('instead')
      for (const { did } of [other, apart]) {
        assert.notInclude(did().join(), 'copy')
        assert.match(did().at(-1) ?? '', handedOver)
      }
    }),
  )

  it.live('hands a copied chat over to an agent that started without a copy, even if one could be made now', () =>
    Effect.gen(function* () {
      const { app, copying, did, id, say, taking } = yield* copied()
      copying.fails = true
      taking.slow = yield* Deferred.make<void, ProviderError>()
      yield* Deferred.fail(taking.slow, new ProviderError({ message: 'refused' }))
      yield* app.threads.sendTurn(id, 'first')
      yield* stateIs(app.threads, id, 'Failed')
      assert.deepStrictEqual(did()[1], 'start null')
      copying.fails = false
      yield* say('second')
      assert.strictEqual(did().length, 4)
      assert.match(did().at(-1) ?? '', /^turn <earlier_conversation>\n.*Codex: re: one\n.*User: first\n.*second$/s)
    }),
  )

  /** Sends a message that the agent never begins to work on. */
  const lose = Effect.fnUntraced(function* (
    {
      app,
      crash,
      id,
    }: {
      readonly app: { readonly threads: Service }
      readonly crash: () => Effect.Effect<unknown>
      readonly id: ThreadId
    },
    text: string,
  ) {
    yield* app.threads.sendTurn(id, text)
    yield* stateIs(app.threads, id, 'Running')
    yield* crash()
    yield* stateIs(app.threads, id, 'Failed')
  })

  it.live('tells of the files as they are now until the agent has begun, whatever comes in between', () =>
    Effect.gen(function* () {
      const all = yield* copied()
      yield* lose(all, 'first')
      yield* lose(all, 'second')
      yield* all.again
      yield* all.say('third')
      assert.match(all.did().at(-1) ?? '', /^turn <files>.*User: first\n\nUser: second\n.*third$/s)
      assert.strictEqual(all.did().filter((call) => call.startsWith('copy')).length, 1)
      yield* all.say('fourth')
      assert.strictEqual(all.did().at(-1), 'turn fourth')

      // Its copy is gone with the old sign-in, but not what it has to know.
      const { accounts, threads } = all.app
      const { id: work } = yield* accounts.add('codex')
      yield* threads.configureThread(all.from, work, UNSET)
      yield* chat(all, threads, all.from, 'four')
      yield* chat(all, threads, all.from, 'five')
      const signedOut = { ...all, id: yield* all.fork(all.from, 'five') }
      yield* lose(signedOut, 'first')
      yield* threads.signIn(work).pipe(Stream.take(1), Stream.runDrain)
      yield* all.again
      yield* chat(all, all.app.threads, signedOut.id, 'second')
      assert.strictEqual(all.did().at(-2), `in ${work} start null`)
      assert.match(all.did().at(-1) ?? '', /^turn <earlier_conversation>.*<files>.*second$/s)
    }),
  )

  it.live('says that the agent goes on with its copy when another one was to take over', () =>
    Effect.gen(function* () {
      const all = yield* copied()
      const { app, calls, id, say, texts } = all
      yield* app.threads.configureThread(id, CLAUDE, UNSET)
      yield* lose(all, 'first')
      yield* app.threads.configureThread(id, CODEX, UNSET)
      yield* say('second')
      assert.include(calls, 'start copied')
      assert.deepStrictEqual((yield* texts).slice(-3), ['second', 'Codex goes on.', 're: second'])
      const { items } = yield* snapshot(app.threads, id)
      const notice = items.findLast(({ content }) => content._tag === 'Notice')?.content
      // All that was copied is its own.
      const known = items.find(({ content }) => content._tag === 'AgentMessage')?.id ?? null
      assert.deepStrictEqual(notice && Transcript.joinedIn(notice), {
        from: 'codex',
        to: 'codex',
        account: CODEX,
        since: known,
      })
      yield* app.threads.configureThread(id, CLAUDE, UNSET)
      yield* say('third')
      assert.include(calls.at(-1), 'Codex: re: second')
    }),
  )

  it.live('only copies what the conversation had, as the first message of a turn', () =>
    Effect.gen(function* () {
      const { app, did, emit, from, fork } = yield* copied()
      const { threads } = app
      const more = (text: string) => chat({ emit }, threads, from, text)
      const forks: Array<ThreadId> = [yield* fork(from, 'three')]
      const add = (message: string) => Effect.map(fork(from, message), (id) => void forks.push(id))
      yield* emit({ _tag: 'Notice', text: 'Now works in tree.' })
      yield* more('four')
      // The agent was still in another folder.
      yield* add('three')
      yield* add('four')
      yield* emit({ _tag: 'Notice', text: Transcript.clearedBy('claude') })
      yield* more('five')
      yield* add('four')
      yield* add('five')
      yield* threads.configureThread(from, CLAUDE, UNSET)
      yield* more('six')
      yield* add('five')
      yield* add('six')
      yield* more('seven')
      yield* add('seven')
      const results: Array<boolean> = []
      for (const id of forks) {
        const before = did().length
        yield* threads.sendTurn(id, 'x')
        yield* stateIs(threads, id, 'Running')
        results.push(
          did()
            .slice(before)
            .some((call) => call.includes('copy')),
        )
      }
      assert.deepStrictEqual(results, [true, false, true, false, true, false, false, true])
    }),
  )

  it.live('tells an agent that comes back again what it missed when its message didn’t get through', () =>
    Effect.gen(function* () {
      const { app, crash, id, last, notices, pick, say, starts } = yield* passedOn()
      yield* app.threads.sendTurn(id, 'lost')
      yield* stateIs(app.threads, id, 'Running')
      yield* crash()
      yield* stateIs(app.threads, id, 'Failed')
      yield* say('three')
      assert.strictEqual(starts().at(-1), 'start provider-1')
      assert.match(last(), /User: two\n\n\w+: re: two\n\nUser: lost\n<.*three$/s)

      // Nor does the other one miss it, though Codex never answered.
      yield* pick(CLAUDE, 'claude-1')
      yield* app.threads.sendTurn(id, 'lost too')
      yield* stateIs(app.threads, id, 'Running')
      yield* crash()
      yield* stateIs(app.threads, id, 'Failed')
      yield* pick(CODEX, 'provider-1')
      yield* say('four')
      assert.match(last(), /^turn <not_received>.*User: lost too\n<.*four$/s)
      // Or what it does now would seem to be Claude's.
      assert.deepStrictEqual((yield* notices).filter((text) => text !== 'gone').slice(-2), [
        `Claude ${Transcript.GOES_ON}`,
        'Codex goes on.',
      ])
      yield* pick(CLAUDE, 'claude-1')
      yield* say('five')
      assert.match(
        last(),
        /^turn <earlier.*:\n\nUser: lost\n\n.*User: three.*User: lost too.*User: four\n\nCodex: re: four\n.*five$/s,
      )
    }),
  )

  it.live('says who took over from an agent that did nothing, also to a copy and to that agent', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, emit, launch, ready, taking } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const last = () => calls.findLast((call) => /^(claude )?turn/.test(call)) ?? ''
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: { reason: 'Used up' } })
      yield* stateIs(threads, id, 'Failed')

      conversation.id = 'claude-1'
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* chat({ emit }, threads, id, 'two')
      assert.match(last(), /<not_received>.*User: one\n<\/not_received> two$/s)
      const { items } = yield* snapshot(threads, id)
      const said = items.flatMap(({ content }) => ('text' in content ? [content.text] : []))
      assert.deepStrictEqual(said, ['one', 'Used up', 'two', 'Claude takes over.', 're: two'])

      // Claude's conversation has the first message only because it was told, with the one that is left out here.
      const two = items.find(({ content }) => content._tag === 'UserMessage' && content.text === 'two')
      const fork = (yield* threads.forkThread(id, two?.id ?? assert.fail())).id
      yield* threads.sendTurn(fork, 'instead')
      yield* stateIs(threads, fork, 'Running')
      assert.notInclude(calls.join(), 'copy')
      assert.match(last(), /<not_received>.*User: one\n<\/not_received> instead$/s)

      yield* threads.configureThread(id, CODEX, UNSET)
      conversation.id = 'provider-1'
      taking.slow = yield* Deferred.make<void, ProviderError>()
      yield* Deferred.fail(taking.slow, new ProviderError({ message: 'refused' }))
      yield* threads.sendTurn(id, 'three')
      yield* stateIs(threads, id, 'Failed')
      yield* threads.sendTurn(id, 'four')
      yield* stateIs(threads, id, 'Running')
      assert.match(last(), /User: two\n\nClaude: re: two\n/)
    }),
  )

  for (const how of ['fails', 'never begins'] as const)
    it.live(`says that an account goes on after another one of the same agent took over, which ${how}`, () =>
      Effect.gen(function* () {
        const { conversation, crash, dir, emit, launch, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const { accounts, threads } = yield* launch
        const { id: work } = yield* accounts.add('codex')
        const id = yield* newThread(threads, dir)
        const useUp = Effect.fnUntraced(function* (text: string) {
          yield* threads.sendTurn(id, text)
          yield* stateIs(threads, id, 'Running')
          yield* emit({ _tag: 'TurnStarted' })
          yield* emit({ _tag: 'TurnEnded', failure: { reason: 'Used up' } })
          yield* stateIs(threads, id, 'Failed')
        })
        yield* useUp('one')
        conversation.id = 'provider-2'
        yield* threads.configureThread(id, work, UNSET)
        yield* how === 'fails' ? useUp('two') : lose({ app: { threads }, crash, id }, 'two')
        conversation.id = 'provider-1'
        yield* threads.configureThread(id, CODEX, UNSET)
        yield* chat({ emit }, threads, id, 'three')
        yield* chat({ emit }, threads, id, 'four')
        const notices = (yield* snapshot(threads, id)).items.flatMap(({ content }) =>
          content._tag === 'Notice' && content.joined ? [content.text] : [],
        )
        assert.lengthOf(notices, 2)
        assert.include(notices[0], 'Codex · Work takes over.')
        assert.match(notices[1] ?? '', /^Codex\b.* goes on\.$/)
      }),
    )

  it.live('checks what an agent that comes back knows of the shared files, not what the other one did', () =>
    Effect.gen(function* () {
      const { last, memory, pick, say } = yield* passedOn()
      memory.changed = 1
      yield* say('three')
      assert.include(last(), 'news 1')
      assert.deepInclude(memory.seen, { a: 0, 'project instructions': '0' })
      yield* pick(CLAUDE, 'claude-1')
      yield* say('four')
      assert.include(last(), 'news 1')
    }),
  )

  it.live('hands everything over once the old conversation is gone, or no longer fits', () =>
    Effect.gen(function* () {
      const whole = /^turn <earlier_conversation>.*User: one\n\n.*User: two\n/s
      const lost = yield* passedOn()
      lost.forgotten.is = true
      yield* lost.say('three')
      assert.deepStrictEqual(lost.starts().slice(-2), ['start provider-1', 'start null'])
      assert.match(lost.last(), whole)
      assert.include((yield* lost.notices).at(-1), 'Codex starts anew. It gets the messages above')
      assert.include(lost.last(), 'You (“Codex” below) and Claude worked on this until now.')
      assert.notInclude(lost.last(), 'The files are as they are now')
      // Only that one was lost.
      assert.deepStrictEqual(Object.keys((yield* lost.thread)?.away ?? {}), [CLAUDE])

      const cleared = yield* passedOn()
      yield* cleared.pick(CLAUDE, 'claude-1')
      yield* cleared.app.threads.sendTurn(cleared.id, '/clear')
      yield* stateIs(cleared.app.threads, cleared.id, 'Running')
      yield* cleared.emit({ _tag: 'TurnStarted' })
      yield* cleared.emit({ _tag: 'Notice', text: Transcript.clearedBy('claude') })
      yield* cleared.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(cleared.app.threads, cleared.id, 'Idle')
      yield* cleared.pick(CODEX, 'provider-2')
      yield* cleared.say('three')
      assert.strictEqual(cleared.starts().at(-1), 'start null')
      assert.strictEqual(cleared.last(), 'turn three')

      const moved = yield* passedOn()
      const folder = join(moved.dir, 'project')
      mkdirSync(folder)
      const project = yield* moved.app.threads.addProject(folder)
      const { id } = yield* moved.app.threads.createThread(project.id)
      yield* moved.app.threads.configureThread(id, CODEX, UNSET)
      yield* chat(moved, moved.app.threads, id, 'one')
      yield* moved.app.threads.configureThread(id, CLAUDE, UNSET)
      yield* chat(moved, moved.app.threads, id, 'two')
      yield* moved.app.threads.configureThread(id, CODEX, UNSET)
      renameSync(folder, join(moved.dir, 'elsewhere'))
      yield* moved.app.threads.moveProject(project.id, join(moved.dir, 'elsewhere'))
      assert.deepStrictEqual((yield* threadOf(moved.app.threads, id))?.away, {})
      yield* chat(moved, moved.app.threads, id, 'three')
      assert.strictEqual(moved.starts().at(-1), 'start null')
      assert.match(moved.last(), whole)
    }),
  )

  describe('/clear, for an agent that has none', () => {
    const clear = Effect.fnUntraced(function* (threads: Service, id: ThreadId, text = '/clear') {
      yield* threads.sendTurn(id, text)
      yield* stateIs(threads, id, text === '/clear' ? 'Idle' : 'Failed')
    })

    for (const isRestarted of [false, true])
      it.live(`starts a new conversation without what was before${isRestarted ? ', also after a restart' : ''}`, () =>
        Effect.gen(function* () {
          const { again, app, id, last, notices, pick, say, starts, thread } = yield* passedOn()
          yield* say('three')
          yield* clear(app.threads, id)
          assert.strictEqual((yield* notices).at(-1), 'Codex no longer sees the messages above.')
          assert.match(last(), /three$/)
          assert.deepInclude(yield* thread, { context: null, away: {} })
          if (isRestarted) yield* again
          yield* pick(CODEX, 'provider-2')
          yield* say('four')
          assert.deepStrictEqual([starts().at(-1), last()], ['start null', 'turn four'])
          // Nor does the other one go on with what it had.
          yield* pick(CLAUDE, 'claude-2')
          yield* say('five')
          assert.strictEqual(starts().at(-1), 'claude start null')
          assert.match(last(), /:\n\nUser: four\n\nCodex: re: four\n<.*five$/s)
        }),
      )

    it.live('says what that ended', () =>
      Effect.gen(function* () {
        const { app, emit, id, notices, say } = yield* passedOn()
        yield* say('three')
        yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: '1', name: 'npm run dev' }] })
        yield* app.threads.workspace.pipe(
          Stream.takeUntil((w) => w.threads.some(({ background }) => background.length > 0)),
          Stream.runDrain,
          soon,
        )
        yield* clear(app.threads, id)
        assert.deepStrictEqual((yield* notices).slice(-2), [
          '/clear ended what was still running: npm run dev',
          'Codex no longer sees the messages above.',
        ])
      }),
    )

    it.live('leaves a copied chat without a copy of the conversation', () =>
      Effect.gen(function* () {
        const { app, did, id, say } = yield* copied()
        yield* clear(app.threads, id)
        yield* say('new')
        assert.deepStrictEqual(did(), ['start null', 'turn new'])
      }),
    )

    it.live('takes no text with it, and is left to a skill of that name', () =>
      Effect.gen(function* () {
        const { app, id, installed, last, notices, say } = yield* passedOn()
        yield* clear(app.threads, id, '/clear the cache')
        assert.include((yield* notices).at(-1), 'Send /clear by itself')
        installed.push('clear')
        yield* say('/clear')
        assert.match(last(), /\/clear$/)
      }),
    )

    it.live('is in the list of commands', () =>
      Effect.gen(function* () {
        const { app, dir } = yield* passedOn()
        const { id } = yield* app.threads.addProject(dir)
        const names = (yield* app.threads.listSkills({ projectId: id, threadId: null }, CODEX)).map(({ name }) => name)
        assert.deepStrictEqual(names, ['skill', 'clear'])
      }),
    )

    it.live('asks about the chat’s own folder, whose skills can be others', () =>
      Effect.gen(function* () {
        const { app, dir, id } = yield* passedOn()
        const projectId = (yield* app.threads.findThread(id)).projectId
        const tree = join(dir, 'tree')
        mkdirSync(tree)
        const { id: inTree } = yield* app.threads.createThread(projectId, { worktree: { path: tree, base: null } })
        const askedIn = Effect.fnUntraced(function* (threadId: ThreadId | null) {
          return (yield* app.threads.listSkills({ projectId, threadId }, CODEX))[0]?.description
        })
        assert.deepStrictEqual(yield* Effect.forEach([null, id, inTree], askedIn), [
          realpathSync(dir),
          realpathSync(dir),
          tree,
        ])
      }),
    )
  })

  it.live('never takes an account back to a conversation from before another sign-in', () =>
    Effect.gen(function* () {
      const { again, app, id, last, pick, say, starts, thread } = yield* passedOn()
      const { id: work } = yield* app.accounts.add('codex')
      yield* pick(work, 'work-1')
      yield* say('three')
      yield* pick(CLAUDE, 'claude-1')
      yield* say('four')
      yield* app.threads.signIn(work).pipe(Stream.take(1), Stream.runDrain)
      assert.deepStrictEqual(Object.keys((yield* thread)?.away ?? {}), [CODEX])
      yield* again
      assert.deepStrictEqual(Object.keys((yield* thread)?.away ?? {}), [CODEX])
      yield* pick(work, 'work-2')
      yield* say('five')
      assert.strictEqual(starts().at(-1), `in ${work} start null`)
      assert.match(last(), /User: one\n.*User: four\n/s)
      assert.strictEqual((yield* threadOf(app.threads, id))?.providerThreadOf, work)
    }),
  )

  it.live('starts a thread with the account last used in its project', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('claude')
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, work, UNSET)
      yield* threads.setPermission(id, 'edit')
      const other = join(dir, 'other')
      mkdirSync(other)
      const elsewhere = yield* newThread(threads, other)
      const project = yield* threads.addProject(dir)
      assert.strictEqual((yield* threads.createThread(project.id)).account, work)
      // Another agent that was only asked for a review is not what the user works with.
      const review = yield* threads.createThread(project.id, { aside: 'review' })
      assert.strictEqual(review.permission, 'ask')
      yield* threads.configureThread(review.id, CODEX, UNSET)
      const { account, permission } = yield* threads.createThread(project.id)
      assert.deepStrictEqual([account, permission], [work, 'edit'])
      yield* threads.removeAccount(work)
      // The newest one left that still has its account.
      assert.strictEqual(
        (yield* threads.createThread(project.id)).account,
        (yield* threadOf(threads, elsewhere))?.account,
      )
    }),
  )

  it.live('signs an account in while no thread uses it', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, login, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('codex')
      const id = yield* newThread(threads, dir)
      const signIn = Stream.runCollect(threads.signIn(work))
      assert.include(yield* messageOf(Stream.runDrain(threads.signIn(CODEX))), 'terminal')

      yield* threads.configureThread(id, work, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      assert.include(yield* messageOf(signIn), 'still working')
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')

      const signing = yield* signingIn(threads, work)
      assert.include(calls, 'closed')
      assert.include(yield* messageOf(threads.sendTurn(id, 'b')), 'Settings')
      assert.include(yield* messageOf(Stream.runDrain(threads.signIn(work))), 'Settings')
      yield* accounts.submitCode(work, 'me@work')
      assert.deepStrictEqual(yield* Fiber.join(signing), [{ _tag: 'Link', url: 'https://example.com' }])
      assert.deepStrictEqual(yield* accounts.status(work), { _tag: 'SignedIn', as: 'me@work' })
      yield* threads.sendTurn(id, 'b')
      assert.include(yield* messageOf(accounts.submitCode(work, 'late')), 'no longer')

      // Ends without a sign-in.
      login.status = { _tag: 'SignedOut', command: null }
      const { id: claude } = yield* accounts.add('claude')
      const failing = yield* signingIn(threads, claude)
      yield* accounts.submitCode(claude, 'useless')
      assert.include(yield* messageOf(Fiber.join(failing)), 'not signed in')
    }),
  )

  it.live('stops a sign-in that nobody waits for any more', () =>
    Effect.gen(function* () {
      const { calls, launch } = yield* setup
      const { accounts, threads } = yield* launch
      const { id } = yield* accounts.add('claude')
      yield* threads.signIn(id).pipe(Stream.take(1), Stream.runDrain)
      assert.deepStrictEqual(calls, ['sign-in over'])
      const again = yield* signingIn(threads, id)
      yield* accounts.submitCode(id, 'me')
      yield* Fiber.join(again)
    }),
  )

  it.live('removes an account, but keeps its threads until the user picks another', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, login, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const { accounts, threads } = first
      assert.include(yield* messageOf(threads.removeAccount(CLAUDE)), 'your own')
      const { id: work } = yield* accounts.add('claude')
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, work, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      assert.include(yield* messageOf(threads.removeAccount(work)), 'still working')
      yield* rest.emit({ _tag: 'TurnStarted' })
      yield* rest.emit({ _tag: 'ItemUpdated', item: reply('completed', 'done') })
      yield* rest.emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')

      login.status = { _tag: 'SignedIn', as: 'me@work' }
      login.stuck = true
      assert.include(yield* messageOf(threads.removeAccount(work)), 'offline')
      assert.isTrue(existsSync(join(dir, 'accounts', work)))
      login.stuck = false
      yield* threads.removeAccount(work)
      assert.isFalse(existsSync(join(dir, 'accounts', work)))
      assert.deepStrictEqual(calls.slice(-2), [`claude in ${work} sign out`, `claude in ${work} sign out`])
      assert.lengthOf(yield* accountsOf(threads), 3)
      assert.include(yield* messageOf(threads.sendTurn(id, 'b')), 'removed')
      assert.include(yield* messageOf(threads.configureThread(id, work, UNSET)), 'removed')
      yield* first.quit

      const next = yield* launch
      assert.include(yield* messageOf(next.threads.sendTurn(id, 'b')), 'removed')
      yield* next.threads.configureThread(id, CLAUDE, UNSET)
      yield* chat(rest, next.threads, id, 'b')
      assert.include(calls, 'claude start null')
      assert.include(calls.findLast((call) => call.startsWith('turn')) ?? '', 'Agent: done')
      // A new one is never mistaken for the old one.
      assert.notStrictEqual((yield* next.accounts.add('claude')).id, work)
    }),
  )

  it.live('hands the messages over after another sign-in, which may be somebody else', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready, ...rest } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, quit, threads } = yield* launch
      const { id: work } = yield* accounts.add('claude')
      const [open, unopened] = [yield* newThread(threads, dir), yield* newThread(threads, dir)]
      const forks: Array<ThreadId> = []
      for (const id of [open, unopened]) {
        yield* threads.configureThread(id, work, UNSET)
        yield* chat(rest, threads, id, 'a')
        if (id === unopened) continue
        for (const text of ['b', 'c']) {
          yield* chat(rest, threads, id, text)
          const last = (yield* snapshot(threads, id)).items.findLast(({ content }) => content._tag === 'UserMessage')
          forks.push((yield* threads.forkThread(id, last?.id ?? assert.fail())).id)
        }
      }
      // Also when it is cancelled: the agent may have dropped the old login by then.
      yield* threads.signIn(work).pipe(Stream.take(1), Stream.runDrain)
      const owner = (yield* threadOf(threads, open))?.providerThreadOf
      assert.isNotNull(owner)
      assert.notStrictEqual(owner, work)
      yield* chat(rest, threads, open, 'b')
      const [soonest = assert.fail(), later = assert.fail()] = forks
      yield* chat(rest, threads, soonest, 'in a copy')
      yield* quit
      const next = yield* launch
      yield* chat(rest, next.threads, later, 'in a copy')
      assert.notInclude(calls.join(), 'copy provider')
      assert.lengthOf(
        calls.filter((call) => /^turn .*User: a\n.*in a copy$/s.test(call)),
        2,
      )
      yield* chat(rest, next.threads, unopened, 'b')
      assert.lengthOf(
        calls.filter((call) => call === `claude in ${work} start null`),
        6,
      )
      assert.lengthOf(
        calls.filter((call) => /^turn .*Claude: re: a.*b$/s.test(call)),
        2,
      )

      // A refused sign-in changes nothing.
      const own = yield* newThread(next.threads, dir)
      yield* chat(rest, next.threads, own, 'c')
      yield* Effect.flip(Stream.runDrain(next.threads.signIn(CODEX)))
      assert.strictEqual((yield* threadOf(next.threads, own))?.providerThreadOf, CODEX)
    }),
  )

  it.live('still offers to go on after the new sign-in that a chat stopped for, until it has another account', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, quit, threads } = yield* launch
      const { id: work } = yield* accounts.add('claude')
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, work, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnEnded', failure: { reason: '401', obstacle: { _tag: 'SignedOut' } } })
      yield* stateIs(threads, id, 'Failed')
      const stopped = Effect.fnUntraced(function* (service: Service) {
        const thread = yield* threadOf(service, id)
        return thread ? stoppedBy(thread) : 'gone'
      })
      yield* threads.signIn(work).pipe(Stream.take(1), Stream.runDrain)
      assert.deepStrictEqual(yield* stopped(threads), { _tag: 'SignedOut' })
      yield* quit
      const next = yield* launch
      assert.deepStrictEqual(yield* stopped(next.threads), { _tag: 'SignedOut' })
      yield* next.threads.configureThread(id, CODEX, UNSET)
      assert.isNull(yield* stopped(next.threads))
      yield* next.threads.configureThread(id, work, UNSET)
      yield* next.threads.sendTurn(id, GO_ON.text)
      // It may be somebody else's login, so the refused message goes along.
      yield* stateIs(next.threads, id, 'Running')
      assert.match(calls.findLast((call) => call.startsWith('turn')) ?? '', /never reached you:\n\nUser: a\n.*Go on/s)
    }),
  )

  it.live('lists the models again after a sign-in, however it ended', () =>
    Effect.gen(function* () {
      const { calls, dir, launch } = yield* setup
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('codex')
      const project = yield* threads.addProject(dir)
      yield* threads.listModels(project.id, work)
      const signing = yield* signingIn(threads, work)
      // Waits, rather than saying something that is over in a moment.
      const listing = yield* Effect.forkChild(threads.listModels(project.id, work))
      yield* Effect.sleep('50 millis')
      yield* Fiber.interrupt(signing)
      yield* Fiber.join(listing)
      const models = `in ${work} models true`
      assert.deepStrictEqual(calls, [models, 'sign-in over', models])
    }),
  )

  it.live('removes an account only once its agents have stopped', () =>
    Effect.gen(function* () {
      const { calls, conversation, dir, launch, login, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, threads } = yield* launch
      const { id: work } = yield* accounts.add('claude')
      const id = yield* newThread(threads, dir)
      yield* threads.configureThread(id, work, UNSET)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      login.status = { _tag: 'SignedIn', as: 'me' }
      conversation.closing = Duration.millis(200)
      yield* threads.deleteProject((yield* threads.addProject(dir)).id)
      yield* threads.removeAccount(work)
      assert.deepStrictEqual(calls.slice(-2), ['closed', `claude in ${work} sign out`])
    }),
  )

  it.live('moves a chat to a worktree until its agent has a conversation there', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const { id: projectId } = yield* threads.addProject(dir)
      const place = { projectId, threadId: id }
      const [one, two] = ['one', 'two'].map((name) => ({ path: join(dir, name), base: null }))
      if (!one || !two) return
      mkdirSync(one.path)
      mkdirSync(two.path)
      yield* threads.moveThread(id, one)
      yield* threads.moveThread(id, two)
      assert.strictEqual(yield* threads.folderOf(place), two.path)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      assert.include((yield* Effect.flip(threads.vacate(two.path, Effect.void))).message, 'still working')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'done') })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      assert.include((yield* Effect.flip(threads.moveThread(id, one))).message, 'belongs to its folder')

      yield* threads.vacate(two.path, Effect.void)
      assert.strictEqual(calls.at(-1), 'closed')
      rmSync(two.path, { recursive: true })
      assert.include((yield* Effect.flip(threads.sendTurn(id, 'b'))).message, `folder is gone: ${two.path}`)
      yield* quit

      const again = (yield* launch).threads
      yield* again.moveThread(id, null)
      yield* again.sendTurn(id, 'c')
      yield* stateIs(again, id, 'Running')
      assert.include(calls, 'start null')
      assert.include(calls.at(-1), '<earlier_conversation>')
    }),
  )

  it.live('says that a project’s folder is gone, and goes on where it is now', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, memory, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const [shop, moved, other, tree] = ['shop', 'moved', 'other', 'tree'].map((name) => join(realpathSync(dir), name))
      if (!shop || !moved || !other || !tree) return
      for (const path of [shop, other, tree]) mkdirSync(path)
      const id = yield* newThread(threads, shop)
      const { id: projectId } = yield* threads.addProject(shop)
      yield* threads.addProject(other)
      const talk = Effect.fnUntraced(function* (chat: ThreadId) {
        yield* threads.sendTurn(chat, 'a')
        yield* stateIs(threads, chat, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'done') })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, chat, 'Idle')
      })
      yield* talk(id)
      const { id: inTree } = yield* threads.createThread(projectId, { worktree: { path: tree, base: null } })
      yield* talk(inTree)

      const move = (path: string) => threads.moveProject(projectId, path)
      assert.include((yield* Effect.flip(move(other))).message, 'still there')
      renameSync(shop, moved)
      const count = calls.length
      for (const attempt of [threads.sendTurn(id, 'b'), threads.listModels(projectId, CODEX)])
        assert.include((yield* Effect.flip(attempt)).message, `This project’s folder is gone: ${shop}`)
      assert.strictEqual(calls.length, count)
      assert.strictEqual(yield* threads.folderOf({ projectId, threadId: inTree }), tree)
      assert.include((yield* Effect.flip(move(other))).message, 'other')
      assert.include((yield* Effect.flip(move(shop))).message, 'is not a folder')
      assert.deepStrictEqual(memory.moved, [])
      yield* move(moved)
      assert.deepStrictEqual(memory.moved, [[shop, moved]])
      assert.strictEqual((yield* threads.findThread(inTree)).providerThreadOf, CODEX)
      yield* quit

      const again = (yield* launch).threads
      assert.strictEqual((yield* again.findProject(projectId)).path, moved)
      yield* again.sendTurn(id, 'c')
      yield* stateIs(again, id, 'Running')
      assert.strictEqual(calls.at(-2), 'start null')
      assert.include(calls.at(-1), '<earlier_conversation>')
    }),
  )

  it.live('tells the new conversation of a moved project also what the old one never answered', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const [shop, store] = [join(realpathSync(dir), 'shop'), join(realpathSync(dir), 'store')]
      mkdirSync(shop)
      const id = yield* newThread(threads, shop)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: { reason: 'limit' } })
      yield* stateIs(threads, id, 'Failed')
      renameSync(shop, store)
      yield* threads.moveProject((yield* threads.findThread(id)).projectId, store)
      yield* threads.sendTurn(id, 'Go on.')
      yield* stateIs(threads, id, 'Running')
      assert.strictEqual(calls.at(-2), 'start null')
      assert.include(calls.at(-1), '<not_received>')
      assert.include(calls.at(-1), 'User: a\n')
    }),
  )

  it.live('starts the agent anew once the memory is somewhere else, with the same conversation', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, memory, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const [shop, store, tree] = ['shop', 'store', 'tree'].map((name) => join(realpathSync(dir), name))
      if (!shop || !store || !tree) return
      for (const folder of [shop, tree]) mkdirSync(folder)
      const { id: projectId } = yield* threads.addProject(shop)
      const { id } = yield* threads.createThread(projectId, { worktree: { path: tree, base: null } })
      const turn = Effect.fnUntraced(function* (text: string) {
        yield* threads.sendTurn(id, text)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      yield* turn('a')
      yield* turn('b')
      renameSync(shop, store)
      yield* threads.moveProject(projectId, store)
      memory.dir = '/moved'
      yield* turn('c')
      yield* turn('d')
      const starts = calls.filter((call) => / ?start /.test(call))
      assert.deepStrictEqual(starts, ['claude start null', 'claude start provider-1'])
    }),
  )

  it.live('makes Claude’s own memory that of a repo only while no chat of it works, and none begins meanwhile', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, memory, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const [shop, tree, other] = ['shop', 'tree', 'other'].map((name) => join(realpathSync(dir), name))
      if (!shop || !tree || !other) return
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' })
      for (const folder of [shop, other]) {
        git('init', '-q', folder)
        git('-C', folder, 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'x')
      }
      git('-C', shop, 'worktree', 'add', '-q', tree)
      const { id: projectId } = yield* threads.addProject(shop)
      const { id } = yield* threads.createThread(projectId, { worktree: { path: tree, base: null } })
      const begin = Effect.gen(function* () {
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
      })
      const end = Effect.gen(function* () {
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
      })
      const use = threads.useClaudesMemory(projectId, undefined)
      const refusal = Effect.map(Effect.flip(use), ({ message }) => message)
      yield* begin
      assert.strictEqual(yield* refusal, 'A chat is still working in this repo.')
      // One of another repo doesn't matter.
      yield* threads.useClaudesMemory((yield* threads.addProject(other)).id, undefined)
      yield* emit({ _tag: 'TimerChanged', timer: { at: Date.now() + 60_000 } })
      yield* end
      assert.strictEqual(yield* refusal, 'A chat is still working in this repo.')
      assert.deepStrictEqual(memory.claudes, [other])

      yield* begin
      yield* emit({ _tag: 'TimerChanged', timer: null })
      yield* end
      const switched = yield* Deferred.make<void>()
      memory.switches = switched
      const using = yield* Effect.forkChild(use, { startImmediately: true })
      yield* Effect.sleep('50 millis')
      const count = calls.length
      yield* threads.sendTurn(id, 'b')
      yield* Effect.sleep('100 millis')
      assert.strictEqual(calls.length, count)
      memory.dir = '/claudes'
      yield* Deferred.succeed(switched, undefined)
      yield* Fiber.join(using)
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(memory.claudes, [other, shop])
      assert.strictEqual(calls.filter((call) => / ?start /.test(call)).at(-1), 'claude start provider-1')
    }),
  )

  it.live('brings the memory along when only the capitals of a project’s folder changed', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, memory, ready } = yield* setup
      const [old, now, tree] = ['Shop', 'shop', 'tree'].map((name) => join(realpathSync(dir), name))
      if (!old || !now || !tree) return
      mkdirSync(old)
      // Only on a disk that ignores them, as a Mac's does.
      if (!existsSync(now)) return
      mkdirSync(tree)
      yield* Deferred.succeed(ready, undefined)
      const { quit, threads } = yield* launch
      const id = yield* newThread(threads, old)
      const { id: projectId } = yield* threads.addProject(old)
      const { id: inTree } = yield* threads.createThread(projectId, { worktree: { path: tree, base: null } })
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'TurnEnded', failure: null })
      yield* stateIs(threads, id, 'Idle')
      renameSync(old, now)
      // The worktree has its memory from the same repo. Not without it, or the agent would hear that all was deleted.
      memory.stuck = true
      assert.include((yield* Effect.flip(threads.sendTurn(inTree, 'b'))).message, 'disk full')
      memory.stuck = false
      const places = [id, inTree].map((threadId) => threads.folderOf({ projectId, threadId }))
      assert.deepStrictEqual(yield* Effect.all(places, { concurrency: 2 }), [now, tree])
      assert.deepStrictEqual(memory.moved, [[old, now]])
      assert.strictEqual((yield* threads.addProject(now)).id, projectId)
      yield* quit

      const again = (yield* launch).threads
      assert.strictEqual((yield* again.findProject(projectId)).path, now)
      yield* again.sendTurn(id, 'c')
      yield* stateIs(again, id, 'Running')
      // It goes on with its conversation.
      assert.notStrictEqual(calls.at(-2), 'start null')
      assert.strictEqual(memory.moved.length, 1)
    }),
  )

  it.live('knows a project whose folder changed its capitals, and lives with one that was added twice', () =>
    Effect.gen(function* () {
      const { dir, launch, memory } = yield* setup
      const [old, now, gone] = ['Shop', 'shop', 'gone'].map((name) => join(realpathSync(dir), name))
      if (!old || !now || !gone) return
      mkdirSync(old)
      // Only on a disk that ignores them, as a Mac's does.
      if (!existsSync(now)) return
      mkdirSync(gone)
      const { quit, threads } = yield* launch
      const { id: projectId } = yield* threads.addProject(old)
      const { id: lost } = yield* threads.addProject(gone)
      renameSync(old, now)
      rmSync(gone, { recursive: true })
      assert.strictEqual((yield* threads.addProject(now)).id, projectId)
      assert.include((yield* Effect.flip(threads.moveProject(lost, now))).message, 'has this folder')
      yield* quit

      // As the app did before it compared them so.
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.prepare('UPDATE projects SET path = ? WHERE id = ?').run(now, lost)
      db.close()
      const again = (yield* launch).threads
      const places = [projectId, lost].map((id) => again.folderOf({ projectId: id, threadId: null }))
      assert.deepStrictEqual(yield* Effect.all(places), [old, now])
      assert.deepStrictEqual(memory.moved, [[old, now]])
    }),
  )

  it.live('lets no agent into a worktree while it is being removed', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const one = { path: join(dir, 'one'), base: null }
      mkdirSync(one.path)
      yield* threads.moveThread(id, one)
      const remove = Effect.gen(function* () {
        const { message } = yield* Effect.orDie(Effect.flip(threads.sendTurn(id, 'a')))
        assert.include(message, 'being removed')
        yield* new Rejected({ message: 'Changed meanwhile.' })
      })
      assert.strictEqual((yield* Effect.flip(threads.vacate(one.path, remove))).message, 'Changed meanwhile.')
      assert.deepStrictEqual(calls, [])
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
    }),
  )

  it.live('notes the branch of a removed worktree only for the chats that are still in it', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const [stays, moves, goes] = [
        yield* newThread(threads, dir),
        yield* newThread(threads, dir),
        yield* newThread(threads, dir),
      ]
      const one = { path: join(dir, 'one'), base: null }
      mkdirSync(one.path)
      for (const id of [goes, moves, stays]) yield* threads.moveThread(id, one)
      const remove = Effect.orDie(Effect.andThen(threads.moveThread(moves, null), threads.deleteThread(goes)))
      yield* threads.vacate(one.path, remove, 'fix')
      assert.deepStrictEqual((yield* threads.findThread(stays)).worktree, { ...one, branch: 'fix' })
      assert.isNull((yield* threads.findThread(moves)).worktree)
      yield* Effect.flip(threads.findThread(goes))
    }),
  )

  it.live('keeps a message until the worktree is there', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const { id: projectId } = yield* threads.addProject(dir)
      const made = yield* Deferred.make<{ worktree: Worktree; notices: ReadonlyArray<string> }, Rejected>()
      yield* threads.prepareWorktree(id, () => Deferred.await(made))
      yield* Effect.flip(threads.prepareWorktree(id, () => Deferred.await(made)))
      yield* Effect.flip(threads.moveThread(id, null))
      yield* threads.queueMessage(id, { text: 'a', images: [] }, 'now')
      yield* Effect.sleep('50 millis')
      assert.deepStrictEqual(calls, [])
      mkdirSync(join(dir, 'one'))
      yield* Deferred.succeed(made, { worktree: { path: join(dir, 'one'), base: 'main' }, notices: ['Mind this.'] })
      yield* stateIs(threads, id, 'Running')
      assert.strictEqual(yield* threads.folderOf({ projectId, threadId: id }), join(dir, 'one'))
      assert.deepStrictEqual(
        (yield* snapshot(threads, id)).items.map(({ content }) => content),
        [
          { _tag: 'Notice', text: 'Mind this.' },
          { _tag: 'UserMessage', text: 'a', upTo: null },
        ],
      )
    }),
  )

  it.live('says so when the app was quit before the worktree was there', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const started = yield* Deferred.make<void>()
      yield* first.threads.prepareWorktree(id, () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never))
      yield* Deferred.await(started)
      yield* first.quit
      const { threads } = yield* launch
      const [notice] = (yield* snapshot(threads, id)).items
      assert.strictEqual(notice?.status, 'failed')
      assert.include(notice?.content._tag === 'Notice' ? notice.content.text : '', 'works where it did')
    }),
  )

  it.live('makes a worktree also when that can’t be noted for a crash', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.exec("CREATE TRIGGER broken BEFORE INSERT ON settings BEGIN SELECT RAISE(FAIL, 'full'); END")
      const made = yield* Deferred.make<void>()
      const worktree = { path: dir, base: null }
      yield* threads.prepareWorktree(id, () => Effect.as(Deferred.succeed(made, undefined), { worktree, notices: [] }))
      yield* Deferred.await(made).pipe(soon)
      db.exec('DROP TRIGGER broken')
      db.close()
    }),
  )

  it.live('has every chat that a crash cut off unread at once, and still after the next start', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const ids = [
        yield* newThread(first.threads, dir),
        yield* newThread(first.threads, dir),
        yield* newThread(first.threads, dir),
        yield* newThread(first.threads, dir),
      ] as const
      const [working, waiting, preparing, idle] = ids
      yield* first.quit
      const db = new DatabaseSync(join(dir, 'data.db'))
      const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      set.run('working', JSON.stringify([[working, 'm']]))
      set.run('left', JSON.stringify([[waiting, { isWaiting: true, what: 'the timer' }]]))
      // One was still working in its old folder.
      set.run('preparing', JSON.stringify([working, preparing].map((id) => [id, null])))
      db.close()
      const unread = Effect.fnUntraced(function* (threads: Service) {
        const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
        assert.deepStrictEqual(
          workspace?.threads.map(({ id }) => id),
          ids.toReversed(),
        )
        return workspace?.threads.flatMap(({ id, unread }) => (unread === null ? [] : id))
      })
      const second = yield* launch
      assert.deepStrictEqual(yield* unread(second.threads), [preparing, waiting, working])
      assert.isNull((yield* second.threads.findThread(idle)).unread)
      yield* second.quit
      const third = yield* launch
      assert.deepStrictEqual(yield* unread(third.threads), [preparing, waiting, working])
      yield* third.quit
    }),
  )

  it.live('says so once when the app crashed or was quit before the worktree was there, and not after', () =>
    Effect.gen(function* () {
      const { calls, dir, launch } = yield* setup
      const first = yield* launch
      const [cut, done] = [yield* newThread(first.threads, dir), yield* newThread(first.threads, dir)]
      const worktree = { path: join(dir, 'one'), base: null }
      mkdirSync(worktree.path)
      yield* first.threads.prepareWorktree(done, () => Effect.succeed({ worktree, notices: [] }))
      const moved = yield* newThread(first.threads, dir)
      yield* first.threads.moveThread(moved, worktree)
      yield* first.threads.prepareWorktree(moved, () => Effect.never)
      const started = yield* Deferred.make<void>()
      yield* first.threads.prepareWorktree(cut, () =>
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
      )
      yield* Deferred.await(started)
      yield* first.threads.queueMessage(cut, { text: 'a', images: [] }, 'afterTurn')

      // A crash gives the first no chance to say anything.
      const second = yield* launch
      const noticesOf = (threads: Service, id: ThreadId) =>
        Effect.map(snapshot(threads, id), ({ items }) =>
          items.map(({ content }) => (content._tag === 'Notice' ? content.text : '')),
        )
      const [notice, ...others] = yield* noticesOf(second.threads, cut)
      assert.include(notice, 'stopped before the worktree was ready')
      assert.deepStrictEqual(others, [])
      assert.deepStrictEqual(yield* noticesOf(second.threads, done), [])
      assert.lengthOf(yield* noticesOf(second.threads, moved), 1)
      const thread = yield* second.threads.findThread(cut)
      assert.isNotNull(thread.unread)
      assert.deepStrictEqual(
        thread.queue.map(({ text }) => text),
        ['a'],
      )
      assert.deepStrictEqual(calls, [])
      yield* second.quit

      const third = yield* launch
      assert.lengthOf(yield* noticesOf(third.threads, cut), 1)
      const again = yield* Deferred.make<void>()
      yield* third.threads.prepareWorktree(cut, () => Effect.andThen(Deferred.succeed(again, undefined), Effect.never))
      yield* Deferred.await(again)
      yield* third.quit
      assert.lengthOf(yield* noticesOf((yield* launch).threads, cut), 2)
    }),
  )

  for (const table of ['threads', 'items'] as const)
    it.live(`says so and sends nothing when the new worktree can’t be saved: ${table}`, () =>
      Effect.gen(function* () {
        const { calls, dir, launch } = yield* setup
        const first = yield* launch
        const { threads } = first
        const id = yield* newThread(threads, dir)
        const made = yield* Deferred.make<{ worktree: Worktree; notices: ReadonlyArray<string> }, Rejected>()
        yield* threads.prepareWorktree(id, () => Deferred.await(made))
        yield* threads.queueMessage(id, { text: 'a', images: [] }, 'afterTurn')
        const sending = yield* Effect.forkChild(Effect.flip(threads.sendTurn(id, 'b')))
        yield* Effect.sleep('20 millis')
        const disk = breaking(dir)
        disk.fail(table)
        const worktree = { path: dir, base: null }
        // Either the worktree can't be saved, or the reason why there is none.
        yield* table === 'threads'
          ? Deferred.succeed(made, { worktree, notices: [] })
          : Deferred.fail(made, new Rejected({ message: 'No room.' }))
        const { message } = yield* Fiber.join(sending)
        assert.include(message, table === 'threads' ? 'works where it did' : 'No room.')
        const { items } = yield* snapshot(threads, id)
        assert.deepStrictEqual(
          items.map(({ content, status }) => [status, content]),
          [['failed', { _tag: 'Notice', text: message }]],
        )
        disk.mend()
        // Whatever is saved next doesn't bring it back.
        yield* threads.renameThread(id, 'Mine')
        const isWaiting = Effect.fnUntraced(function* (threads: Service) {
          const { queue, worktree } = yield* threads.findThread(id)
          assert.isNull(worktree)
          assert.deepStrictEqual(
            queue.map(({ text }) => text),
            ['a'],
          )
        })
        yield* isWaiting(threads)
        yield* first.quit
        yield* isWaiting((yield* launch).threads)
        assert.deepStrictEqual(calls, [])
      }),
    )

  it.live('goes to its worktree also when a notice about it can’t be saved', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const worktree = { path: dir, base: null }
      const made = yield* Deferred.make<{ worktree: Worktree; notices: ReadonlyArray<string> }>()
      yield* threads.prepareWorktree(id, () => Deferred.await(made))
      const sending = yield* Effect.forkChild(Effect.flip(threads.sendTurn(id, 'a')))
      yield* Effect.sleep('20 millis')
      breaking(dir).fail('items')
      yield* Deferred.succeed(made, { worktree, notices: ['Mind this.'] })
      // The message is told what is wrong by its own turn.
      assert.include((yield* Fiber.join(sending)).message, 'The disk is full')
      assert.deepStrictEqual((yield* threads.findThread(id)).worktree, worktree)
      assert.deepStrictEqual((yield* snapshot(threads, id)).items[0]?.content, { _tag: 'Notice', text: 'Mind this.' })
    }),
  )

  it.live('sends nothing when the worktree could not be made, and never brings back a deleted chat', () =>
    Effect.gen(function* () {
      const { calls, dir, launch } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const made = yield* Deferred.make<never, Rejected>()
      yield* threads.prepareWorktree(id, () => Deferred.await(made))
      const sending = yield* Effect.forkChild(Effect.flip(threads.sendTurn(id, 'a')))
      yield* Effect.sleep('20 millis')
      yield* Deferred.fail(made, new Rejected({ message: 'No room.' }))
      assert.strictEqual((yield* Fiber.join(sending)).message, 'No room.')
      assert.deepStrictEqual(
        (yield* snapshot(threads, id)).items.map(({ content }) => content),
        [{ _tag: 'Notice', text: 'No room.' }],
      )
      assert.deepStrictEqual(calls, [])

      const later = yield* Deferred.make<{ worktree: Worktree; notices: ReadonlyArray<string> }>()
      yield* threads.prepareWorktree(id, () => Deferred.await(later))
      yield* threads.deleteThread(id)
      yield* Deferred.succeed(later, { worktree: { path: dir, base: null }, notices: ['x'] })
      yield* Effect.sleep('50 millis')
      const db = new DatabaseSync(join(dir, 'data.db'), { readOnly: true })
      assert.deepStrictEqual(db.prepare('SELECT id FROM threads').all(), [])
      db.close()
    }),
  )
})

describe('Messages', () => {
  const messageOf = <A, R>(effect: Effect.Effect<A, { readonly message: string }, R>) =>
    Effect.map(Effect.flip(effect), ({ message }) => message)
  const threadOf = (threads: Service, id: ThreadId) =>
    threads.workspace.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map(([workspace]) => workspace?.threads.find((thread) => thread.id === id)),
    )
  const queued = (threads: Service, id: ThreadId) =>
    Effect.map(threadOf(threads, id), (thread) => thread?.queue.map(({ text }) => text))
  const say = (text: string) => ({ text, images: [] })
  const ended = { _tag: 'TurnEnded', failure: null } as const
  const turnsIn = (calls: ReadonlyArray<string>) =>
    calls.flatMap((call) => (/^turn|^steer|^interrupt$/.test(call) ? [call.replace('news 0 ', '')] : []))

  /** A turn starts after its checkpoint, for which git runs. */
  const lastIs = (calls: ReadonlyArray<string>, call: string) =>
    Effect.suspend(() => (turnsIn(calls).at(-1) === call ? Effect.void : Effect.fail('not yet'))).pipe(
      Effect.retry(Schedule.spaced('5 millis')),
      soon,
    )

  const turnIs = (calls: ReadonlyArray<string>, text: string) => lastIs(calls, `turn ${text}`)
  const untilTurn = (calls: ReadonlyArray<string>, turn: RegExp) =>
    Effect.suspend(() => (turn.test(turnsIn(calls).at(-1) ?? '') ? Effect.void : Effect.fail(turnsIn(calls)))).pipe(
      Effect.retry(Schedule.spaced('5 millis')),
    )

  it.live('sends what was queued in order, each after the turn before it, without being idle in between', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const states: Array<string | undefined> = []
      yield* threads.workspace.pipe(
        Stream.runForEach((w) =>
          Effect.sync(() => states.push(w.threads.find((thread) => thread.id === id)?.state._tag)),
        ),
        Effect.forkChild,
      )
      yield* threads.queueMessage(id, say('a'), 'afterTurn')
      yield* stateIs(threads, id, 'Running')
      for (const text of ['b', 'c', 'd']) yield* threads.queueMessage(id, say(text), 'afterTurn')
      assert.include(yield* messageOf(threads.queueMessage(id, say(' '), 'afterTurn')), 'Write a message')
      const [, second] = (yield* threadOf(threads, id))?.queue ?? []
      if (!second) return assert.fail('not queued')
      yield* threads.unqueueMessage(id, second.id)
      assert.include(yield* messageOf(threads.unqueueMessage(id, second.id)), 'sent already')
      states.length = 0
      for (const text of ['b', 'd']) {
        yield* emit(ended)
        yield* turnIs(calls, text)
      }
      assert.notInclude(states, 'Idle')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'turn b', 'turn d'])
      const { items } = yield* snapshot(threads, id)
      assert.deepStrictEqual(
        items.map(({ content }) => content._tag === 'UserMessage' && content.text),
        ['a', 'b', 'd'],
      )
    }),
  )

  it.live(
    'tells how a command of the user’s ended like a message, but only queues it after Stop or in the archive',
    () =>
      Effect.gen(function* () {
        const { calls, dir, emit, launch, ready } = yield* setup
        yield* Deferred.succeed(ready, undefined)
        const { threads } = yield* launch
        const ran = (text: string) => ({ ...say(text), ran: { command: `run ${text}`, code: 0 } })
        const id = yield* newThread(threads, dir)
        yield* threads.sendTurn(id, 'a')
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* threads.tellRan(id, ran('b'), 0)
        assert.deepStrictEqual(yield* queued(threads, id), ['b'])
        yield* emit(ended)
        yield* turnIs(calls, 'b')
        const { items } = yield* snapshot(threads, id)
        const last = items.findLast(({ content }) => content._tag === 'UserMessage')?.content
        assert.deepInclude(last, { text: 'b', ran: { command: 'run b', code: 0 } })

        yield* emit({ _tag: 'TurnStarted' })
        yield* threads.interrupt(id)
        yield* emit(ended)
        yield* stateIs(threads, id, 'Idle')
        yield* threads.tellRan(id, ran('c'), 0)
        assert.deepStrictEqual(yield* queued(threads, id), ['c'])
        assert.strictEqual((yield* threads.findThread(id)).state._tag, 'Idle')
        // One that the user started after their Stop is a reason to go on.
        yield* threads.tellRan(id, ran('d'), yield* threads.haltsOf(id))
        yield* turnIs(calls, 'd')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit(ended)
        yield* turnIs(calls, 'c')
        yield* emit(ended)
        yield* stateIs(threads, id, 'Idle')

        // Nor after a second Stop, when the chat was stopped already as the command started.
        const stop = Effect.fnUntraced(function* (text: string) {
          yield* threads.sendTurn(id, text)
          yield* turnIs(calls, text)
          yield* emit({ _tag: 'TurnStarted' })
          yield* threads.interrupt(id)
          yield* emit(ended)
          yield* stateIs(threads, id, 'Idle')
        })
        yield* stop('one')
        const halts = yield* threads.haltsOf(id)
        yield* stop('two')
        yield* threads.tellRan(id, ran('g'), halts)
        assert.deepStrictEqual(yield* queued(threads, id), ['g'])
        yield* threads.sendQueued(id)
        yield* turnIs(calls, 'g')
        yield* emit(ended)
        yield* stateIs(threads, id, 'Idle')

        yield* threads.archive(id, true)
        yield* threads.tellRan(id, ran('e'), 0)
        assert.deepStrictEqual(yield* queued(threads, id), ['e'])
        assert.isTrue((yield* threads.findThread(id)).archived)

        const fresh = yield* newThread(threads, dir)
        yield* threads.tellRan(fresh, ran('f'), 0)
        yield* turnIs(calls, 'f')
        assert.strictEqual((yield* threads.findThread(fresh)).title, 'run f')
      }),
  )

  it.live('keeps the queue after Stop, a failure and a restart, until the user sends it', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      for (const text of ['b', 'c', 'd']) yield* first.threads.queueMessage(id, say(text), 'afterTurn')
      yield* first.threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(first.threads, id, 'Idle')
      assert.deepStrictEqual(yield* queued(first.threads, id), ['b', 'c', 'd'])
      yield* first.threads.sendQueued(id)
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* crash()
      yield* stateIs(first.threads, id, 'Failed')
      yield* first.quit

      const { threads } = yield* launch
      yield* Effect.sleep('30 millis')
      assert.deepStrictEqual(yield* queued(threads, id), ['c', 'd'])
      assert.strictEqual((yield* threadOf(threads, id))?.state._tag, 'Idle')
      yield* threads.sendQueued(id)
      yield* stateIs(threads, id, 'Running')
      yield* emit(ended)
      yield* turnIs(calls, 'd')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'interrupt', 'turn b', 'turn c', 'turn d'])
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.sendQueued(id)
      assert.strictEqual((yield* threadOf(threads, id))?.state._tag, 'Idle')
    }),
  )

  it.live('sends a list one line at a time, and what failed holds up the rest, also after a restart', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const far = Effect.fnUntraced(function* (threads: Service) {
        const { items } = yield* snapshot(threads, id)
        const list = listNow(items, (yield* threadOf(threads, id))?.queue ?? [], false)
        return [...(list?.begun ?? []).map(({ line, mark }) => `${line} ${mark}`), `of ${list?.of}`]
      })
      yield* first.threads.sendLines(id, say('Fix:\n- a\n- b\n- c'))
      yield* turnIs(calls, 'Fix:\n\na')
      assert.deepStrictEqual(yield* queued(first.threads, id), ['Fix:\n\nb', 'Fix:\n\nc'])
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* turnIs(calls, 'Fix:\n\nb')
      yield* emit({ _tag: 'TurnStarted' })
      yield* crash()
      yield* stateIs(first.threads, id, 'Failed')
      assert.deepStrictEqual(yield* far(first.threads), ['a done', 'b failed', 'of 3'])
      yield* first.quit

      const { threads } = yield* launch
      yield* Effect.sleep('30 millis')
      assert.deepStrictEqual(yield* far(threads), ['a done', 'b failed', 'of 3'])
      assert.deepStrictEqual(yield* queued(threads, id), ['Fix:\n\nc'])
      yield* threads.sendQueued(id)
      yield* turnIs(calls, 'Fix:\n\nc')
      // While it works they wait, after what waits already.
      yield* threads.queueMessage(id, say('d'), 'afterTurn')
      yield* threads.sendLines(id, say('- e\n- f'))
      assert.deepStrictEqual(yield* queued(threads, id), ['d', 'e', 'f'])
      yield* emit(ended)
      yield* turnIs(calls, 'd')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      // With nothing to do it goes at once, as any message, and the rest after it.
      yield* threads.sendLines(id, say('- g\n- h'))
      yield* turnIs(calls, 'g')
      assert.deepStrictEqual(yield* queued(threads, id), ['h', 'e', 'f'])
      assert.deepStrictEqual(yield* far(threads), ['g failed', 'of 2'])
    }),
  )

  it.live('says that a reply was stopped, once, unless a step says so', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const stopped = { _tag: 'Notice', text: 'Stopped.' }
      const said = (threads: Service) =>
        Effect.map(snapshot(threads, id), ({ items }) => items.filter(({ content }) => content._tag === 'Notice'))
      const stopWith = Effect.fnUntraced(function* (item: Item) {
        yield* first.threads.sendTurn(id, 'a')
        yield* stateIs(first.threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'ItemUpdated', item })
        yield* snapshotIs(first.threads, id, ({ items }) => items.some((other) => other.id === item.id))
        yield* first.threads.interrupt(id)
        yield* emit(ended)
        yield* stateIs(first.threads, id, 'Idle')
      })
      const command = { _tag: 'Command', command: 'make', output: '' } as const
      yield* stopWith({ id: ItemId.make('step'), status: 'running', content: command })
      assert.deepStrictEqual(yield* said(first.threads), [])
      // The agent may have told so itself.
      yield* stopWith({ id: ItemId.make('told'), status: 'interrupted', content: command })
      assert.deepStrictEqual(yield* said(first.threads), [])
      // Another that ran beside it may have ended.
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'ItemUpdated', item: { id: ItemId.make('long'), status: 'running', content: command } })
      yield* emit({ _tag: 'ItemUpdated', item: { id: ItemId.make('short'), status: 'completed', content: command } })
      yield* snapshotIs(first.threads, id, ({ items }) => items.at(-1)?.id === 'short')
      yield* first.threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(first.threads, id, 'Idle')
      assert.deepStrictEqual(yield* said(first.threads), [])
      yield* stopWith(reply('running', 'half a sen'))
      yield* first.quit

      const { threads } = yield* launch
      const last = (yield* snapshot(threads, id)).items.at(-1)
      assert.deepStrictEqual([last?.status, last?.content], ['completed', stopped])
      assert.strictEqual((yield* said(threads)).length, 1)
    }),
  )

  it.live('does not say that a reply was stopped when Stop came just after the one before', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.interrupt(id)
      // Something it left running wakes it.
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'All of it.') })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      assert.notInclude(JSON.stringify((yield* snapshot(threads, id)).items), 'Stopped.')
    }),
  )

  it.live('lets a message join the turn, or queues it: that never stops anything', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready, steering } = yield* setup
      steering.works = true
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* threads.queueMessage(id, say('starting'), 'join')
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      const approval = {
        _tag: 'Action',
        id: ApprovalId.make('1'),
        title: 'Run this?',
        detail: 'rm',
        reason: null,
        options: ['accept'],
      } as const
      yield* emit({ _tag: 'ApprovalRequested', approval })
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* threads.queueMessage(id, say('yes'), 'join')
      assert.lengthOf((yield* threads.peek(id))?.approvals ?? [], 1)
      assert.deepStrictEqual(yield* queued(threads, id), ['starting', 'yes'])
      yield* emit({ _tag: 'ApprovalResolved', id: approval.id })
      yield* stateIs(threads, id, 'Running')
      steering.works = false
      yield* threads.queueMessage(id, say('refused'), 'join')
      assert.deepStrictEqual(turnsIn(calls), ['turn a'])
      yield* emit(ended)
      yield* turnIs(calls, 'refused')
      yield* emit({ _tag: 'TurnStarted' })
      steering.works = true
      yield* threads.queueMessage(id, say('joins'), 'join')
      yield* callIs(calls, 'steer joins')
      assert.notInclude(calls.join(), 'interrupt')
    }),
  )

  it.live('stops the turn for a message that can’t wait, also when it is still starting or the agent dies of it', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* threads.queueMessage(id, say('b'), 'now')
      yield* Deferred.succeed(ready, undefined)
      yield* lastIs(calls, 'interrupt')
      // The agent still has to know what came before.
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'interrupt'])
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'interrupt', 'turn b'])
      // The message says why.
      assert.notInclude(JSON.stringify((yield* snapshot(threads, id)).items), 'Stopped.')
      yield* emit({ _tag: 'TurnStarted' })

      yield* threads.queueMessage(id, say('later'), 'afterTurn')
      yield* threads.queueMessage(id, say('c'), 'now')
      yield* threads.queueMessage(id, say('d'), 'now')
      assert.deepStrictEqual(yield* queued(threads, id), ['c', 'd', 'later'])
      yield* crash()
      yield* turnIs(calls, 'c')
      assert.deepStrictEqual(turnsIn(calls).slice(2), ['turn b', 'interrupt', 'turn c'])
      yield* emit(ended)
      yield* turnIs(calls, 'd')
      assert.deepStrictEqual(yield* queued(threads, id), ['later'])

      // Stop wins from a message that is on its way.
      yield* threads.queueMessage(id, say('e'), 'now')
      yield* threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(yield* queued(threads, id), ['e', 'later'])
    }),
  )

  /** A chat at work that takes messages as it goes, with one that can wait. */
  const atWork = Effect.gen(function* () {
    const all = yield* setup
    const { dir, emit, launch, ready, steering } = all
    yield* Deferred.succeed(ready, undefined)
    steering.works = true
    const launched = yield* launch
    const { threads } = launched
    const id = yield* newThread(threads, dir)
    yield* threads.sendTurn(id, 'a')
    yield* stateIs(threads, id, 'Running')
    yield* emit({ _tag: 'TurnStarted' })
    yield* threads.queueMessage(id, say('later'), 'afterTurn')
    const idOf = (text: string) =>
      Effect.flatMap(threadOf(threads, id), (thread) =>
        Effect.fromNullishOr(thread?.queue.find((message) => message.text === text)?.id),
      )
    const read = (text: string) => Effect.flatMap(idOf(text), (id) => emit({ _tag: 'Steered', id }))
    const queueIs = (...texts: ReadonlyArray<string>) =>
      queued(threads, id).pipe(
        Effect.flatMap((now) => (JSON.stringify(now) === JSON.stringify(texts) ? Effect.void : Effect.fail(now))),
        Effect.retry(Schedule.spaced('5 millis')),
        soon,
      )
    return { ...all, ...launched, id, idOf, read, queueIs }
  })

  it.live('gives a message that can’t wait to the turn, which goes on', () =>
    Effect.gen(function* () {
      const { calls, emit, id, idOf, queueIs, read, threads } = yield* atWork
      yield* threads.queueMessage(id, say('b'), 'now')
      yield* threads.queueMessage(id, say('c'), 'now')
      // Until it is read, it is still queued, but can't be taken back.
      yield* queueIs('b', 'c', 'later')
      const [b, c] = [yield* idOf('b'), yield* idOf('c')]
      const handed = Effect.map(threadOf(threads, id), (thread) => thread?.handed)
      assert.deepStrictEqual(yield* handed, [b, c])
      assert.include(yield* messageOf(threads.unqueueMessage(id, b)), 'sent already')
      yield* read('b')
      yield* queueIs('c', 'later')
      assert.deepStrictEqual(yield* handed, [c])
      yield* read('c')
      yield* queueIs('later')
      assert.strictEqual((yield* threadOf(threads, id))?.state._tag, 'Running')
      yield* emit(ended)
      yield* turnIs(calls, 'later')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'steer b', 'steer c', 'turn later'])
      assert.deepStrictEqual(
        (yield* snapshot(threads, id)).items.map(
          ({ content }) => content._tag === 'UserMessage' && [content.text, content.during],
        ),
        [
          ['a', undefined],
          ['b', true],
          ['c', true],
          ['later', undefined],
        ],
      )
    }),
  )

  it.live('stops a turn that the agent began itself for a message, if there is something it was never told', () =>
    Effect.gen(function* () {
      const { calls, dir: home, emit, launch, ready, steering } = yield* setup
      // Apart from the database.
      const dir = join(home, 'repo')
      mkdirSync(dir)
      yield* Deferred.succeed(ready, undefined)
      steering.works = true
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: dir })
      git('init', '-q')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const wake = Effect.suspend(() => Effect.andThen(emit({ _tag: 'TurnStarted' }), stateIs(threads, id, 'Running')))
      const end = Effect.suspend(() => Effect.andThen(emit(ended), stateIs(threads, id, 'Idle')))
      yield* threads.sendTurn(id, 'one')
      yield* wake
      writeFileSync(join(dir, 'a.txt'), 'one')
      yield* end
      const [one] = (yield* snapshot(threads, id)).items
      yield* putBack(threads, id, one?.id ?? assert.fail())
      yield* wake
      yield* threads.queueMessage(id, say('two'), 'now')
      yield* lastIs(calls, 'interrupt')
      yield* emit(ended)
      yield* soon(untilTurn(calls, /<files_restored>.* two$/s))
      yield* wake
      yield* end

      // Stopped before the agent had it.
      yield* threads.sendTurn(id, 'use Postgres')
      yield* stateIs(threads, id, 'Running')
      yield* threads.interrupt(id)
      yield* end
      yield* wake
      yield* threads.queueMessage(id, say('three'), 'now')
      yield* lastIs(calls, 'interrupt')
      yield* emit(ended)
      yield* soon(untilTurn(calls, /<not_received>.*use Postgres.* three$/s))
      yield* wake
      yield* end

      yield* wake
      yield* threads.queueMessage(id, say('four'), 'now')
      yield* lastIs(calls, 'steer four')
    }),
  )

  it.live('keeps the queue when the turn fails after it has read a message that can’t wait', () =>
    Effect.gen(function* () {
      const { calls, emit, id, queueIs, read, threads } = yield* atWork
      yield* threads.queueMessage(id, say('b'), 'now')
      yield* read('b')
      yield* queueIs('later')
      yield* emit({ _tag: 'TurnEnded', failure: { reason: 'no' } })
      yield* stateIs(threads, id, 'Failed')
      yield* queueIs('later')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'steer b'])
    }),
  )

  const question = (name: string) => ({
    id: ItemId.make(name),
    status: 'completed' as const,
    content: {
      _tag: 'AgentMessage' as const,
      text: name,
      asks: [{ id: 'q', text: name, options: [], many: false, open: true, secret: false }],
    },
  })
  const asksIs = (threads: Service, id: ThreadId, asks: boolean) =>
    threadOf(threads, id).pipe(
      Effect.flatMap((thread) => {
        const state = thread?.state
        return state?._tag === 'Running' && (state.asks !== undefined) === asks ? Effect.void : Effect.fail(state)
      }),
      Effect.retry(Schedule.spaced('5 millis')),
      soon,
    )

  it.live('no longer needs the user once the agent has read the answer, until it asks again', () =>
    Effect.gen(function* () {
      const { emit, id, queueIs, read, threads } = yield* atWork
      yield* emit({ _tag: 'ItemUpdated', item: question('Which database?') })
      yield* asksIs(threads, id, true)
      yield* threads.queueMessage(id, say('SQLite'), 'now')
      yield* read('SQLite')
      yield* queueIs('later')
      yield* asksIs(threads, id, false)
      yield* emit({ _tag: 'ItemUpdated', item: question('Which parts?') })
      yield* asksIs(threads, id, true)
    }),
  )

  it.live('takes a question for answered by a message that saw it, from when the agent has that', () =>
    Effect.gen(function* () {
      const { calls, emit, id, idOf, queueIs, read, threads } = yield* atWork
      const open = Effect.gen(function* () {
        const thread = Option.getOrThrow(Option.fromNullishOr(yield* threadOf(threads, id)))
        return askingIn((yield* snapshot(threads, id)).items, thread).map(({ id }) => id)
      })
      const [first, second] = [question('Which database?'), question('Which parts?')]
      yield* threads.queueMessage(id, { ...say('before'), upTo: null }, 'afterTurn')
      yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'Looking.') })
      yield* threads.queueMessage(id, { ...say('docs too'), upTo: ItemId.make('r') }, 'afterTurn')
      yield* emit({ _tag: 'ItemUpdated', item: first })
      yield* asksIs(threads, id, true)
      yield* threads.queueMessage(id, { ...say('SQLite'), upTo: first.id }, 'now')
      yield* asksIs(threads, id, false)
      yield* emit({ _tag: 'ItemUpdated', item: second })
      yield* asksIs(threads, id, true)
      assert.deepStrictEqual(yield* open, [second.id])
      yield* read('SQLite')
      yield* queueIs('later', 'before', 'docs too')
      assert.deepStrictEqual(yield* open, [second.id])
      yield* threads.unqueueMessage(id, yield* idOf('later'))
      yield* threads.unqueueMessage(id, yield* idOf('before'))

      // Written before it was asked.
      yield* emit(ended)
      yield* turnIs(calls, 'docs too')
      yield* asksIs(threads, id, true)
      assert.deepStrictEqual(yield* open, [second.id])
    }),
  )

  it.live('keeps a question open that came after a message which waits, whoever queued that', () =>
    Effect.gen(function* () {
      const { calls, emit, id, idOf, threads } = yield* atWork
      yield* threads.unqueueMessage(id, yield* idOf('later'))
      // As “Compare models…” does, which can't say what was seen in each chat.
      yield* threads.queueMessage(id, say('docs too'), 'afterTurn')
      yield* emit({ _tag: 'ItemUpdated', item: question('Which database?') })
      yield* emit(ended)
      yield* turnIs(calls, 'docs too')
      yield* asksIs(threads, id, true)
    }),
  )

  it.live('keeps a question open over a quit, and when the user has the chat go on', () =>
    Effect.gen(function* () {
      const { emit, id, launch, quit, threads: before } = yield* atWork
      yield* emit({ _tag: 'ItemUpdated', item: question('Which database?') })
      yield* asksIs(before, id, true)
      yield* quit
      const { threads } = yield* launch
      yield* threads.queueMessage(id, GO_ON, 'afterTurn')
      yield* asksIs(threads, id, true)
    }),
  )

  const OFFER = 'Shall I open the PR?\n\n<replies>Yes | No, leave it</replies>'
  /** What is offered in the chat, and since when it needs the user. */
  const offeredIn = Effect.fnUntraced(function* (threads: Service, id: ThreadId) {
    const thread = yield* threads.findThread(id)
    const { items } = yield* snapshot(threads, id)
    return { replies: repliesIn(items, thread).map(({ label }) => label), isAsked: askedAt(thread.state) !== null }
  })
  const OPEN = { replies: ['Yes', 'No, leave it'], isAsked: true }
  const CLOSED = { replies: [], isAsked: false }
  /** A chat whose first turn has ended with a question. */
  const asked = Effect.gen(function* () {
    const built = yield* setup
    const { dir, emit, launch, ready } = built
    yield* Deferred.succeed(ready, undefined)
    const first = yield* launch
    const id = yield* newThread(first.threads, dir)
    const offer = (name: string) =>
      emit({ _tag: 'ItemUpdated', item: { ...reply('completed', OFFER), id: ItemId.make(name) } })
    yield* first.threads.sendTurn(id, 'a')
    yield* stateIs(first.threads, id, 'Running')
    yield* offer('first')
    const end = (threads: Service) => Effect.andThen(emit(ended), stateIs(threads, id, 'Idle'))
    yield* end(first.threads)
    return { ...built, ...first, id, offer, end }
  })

  it.live('needs the user while the question at its end is open, also after a restart and a follow-up', () =>
    Effect.gen(function* () {
      const { emit, end, id, launch, offer, quit, threads: before } = yield* asked
      assert.deepStrictEqual(yield* offeredIn(before, id), OPEN)
      yield* before.look([id], true)
      yield* quit
      const { threads } = yield* launch
      assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)

      // It goes on by itself.
      yield* threads.sendTurn(id, 'Is it green?', [], 'followUp')
      yield* stateIs(threads, id, 'Running')
      assert.isFalse((yield* offeredIn(threads, id)).isAsked)
      yield* emit({ _tag: 'ItemUpdated', item: { ...reply('completed', 'It is.'), id: ItemId.make('second') } })
      yield* end(threads)
      assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)

      yield* threads.queueMessage(id, say('Yes'), 'afterTurn')
      yield* stateIs(threads, id, 'Running')
      yield* offer('third')
      yield* threads.interrupt(id)
      yield* end(threads)
      // Stopped, so nothing was asked.
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
    }),
  )

  it.live('still needs the user for that question once they skip an earlier one, whose card hid it', () =>
    Effect.gen(function* () {
      const { emit, end, id, offer, threads } = yield* asked
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      const asks = [{ id: 'db', text: 'Which?', options: [], many: false, open: true, secret: false }]
      const content = { _tag: 'AgentMessage', text: 'Which?', asks, wentOn: 1 } as const
      yield* emit({ _tag: 'ItemUpdated', item: { id: ItemId.make('went on'), status: 'completed', content } })
      yield* offer('last')
      yield* end(threads)
      yield* threads.leaveUnanswered(id)
      assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)
      yield* threads.leaveUnanswered(id)
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
    }),
  )

  it.live('no longer needs the user once there is nothing to answer, nor in the archive or in a fork', () =>
    Effect.gen(function* () {
      const { end, id, offer, threads } = yield* asked
      yield* threads.leaveUnanswered(id)
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
      const again = Effect.gen(function* () {
        yield* threads.sendTurn(id, 'again')
        yield* stateIs(threads, id, 'Running')
        yield* offer(randomUUID())
        yield* end(threads)
        assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)
      })
      yield* again
      yield* threads.archive(id, 'leaving')
      yield* threads.archive(id, false)
      assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)
      yield* threads.archive(id, true)
      yield* threads.archive(id, false)
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)

      yield* again
      yield* threads.sendTurn(id, 'Yes')
      yield* stateIs(threads, id, 'Running')
      yield* end(threads)
      const { items } = yield* snapshot(threads, id)
      const last = items.findLast(({ content }) => content._tag === 'UserMessage')
      if (!last) return assert.fail('nothing sent')
      const fork = yield* threads.forkThread(id, last.id)
      assert.deepStrictEqual(yield* offeredIn(threads, fork.id), CLOSED)
    }),
  )

  it.live('keeps the question open when only the end of a command of the user’s follows it', () =>
    Effect.gen(function* () {
      const { calls, emit, end, id, offer, threads } = yield* asked
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* threads.tellRan(id, { ...say('It succeeded.'), ran: { command: 'make', code: 0 } }, 0)
      yield* offer('b')
      yield* emit(ended)
      yield* turnIs(calls, 'It succeeded.')
      yield* stateIs(threads, id, 'Running')
      assert.isFalse((yield* offeredIn(threads, id)).isAsked)
      yield* emit({ _tag: 'ItemUpdated', item: { ...reply('completed', 'Good.'), id: ItemId.make('good') } })
      yield* end(threads)
      assert.deepStrictEqual(yield* offeredIn(threads, id), OPEN)
    }),
  )

  it.live('offers replies only at the end of a turn that nothing follows, and not beside a plan', () =>
    Effect.gen(function* () {
      const { calls, emit, end, id, offer, threads } = yield* asked
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, say('c'), 'afterTurn')
      yield* offer('b')
      yield* emit(ended)
      yield* turnIs(calls, 'c')
      yield* stateIs(threads, id, 'Running')
      yield* offer('c')
      yield* emit({
        _tag: 'ItemUpdated',
        item: { id: ItemId.make('run'), status: 'completed', content: { _tag: 'Command', command: 'ls', output: '' } },
      })
      yield* end(threads)
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
      yield* threads.sendTurn(id, 'd')
      yield* stateIs(threads, id, 'Running')
      yield* emit({
        _tag: 'ItemUpdated',
        item: { id: ItemId.make('plan'), status: 'completed', content: { _tag: 'Proposal', text: '1. Go' } },
      })
      yield* offer('d')
      yield* end(threads)
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
    }),
  )

  it.live('never shows the line with the replies, nor when it is cut off', () =>
    Effect.gen(function* () {
      const { emit, end, id, threads } = yield* asked
      const seen: Array<string> = []
      yield* threads.watch(id).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(JSON.stringify(event)))),
        Effect.forkChild({ startImmediately: true }),
      )
      const isShown = (text: string) =>
        snapshotIs(threads, id, ({ items }) =>
          items.some(({ content }) => content._tag === 'AgentMessage' && content.text.trimEnd() === text),
        )
      const itemId = ItemId.make('streamed')
      const start = { _tag: 'ItemUpdated', item: { ...reply('running', ''), id: itemId } } as const
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      yield* emit(start)
      for (const text of OFFER.replace('Shall', 'If a < b, shall').slice(0, -12))
        yield* emit({ _tag: 'ItemDelta', itemId, text })
      yield* isShown('If a < b, shall I open the PR?')
      yield* threads.interrupt(id)
      yield* end(threads)
      yield* isShown('If a < b, shall I open the PR?')
      assert.notInclude(seen.join('\n'), '<re')
      assert.notInclude(seen.join('\n'), 'leave it</')
      assert.deepStrictEqual(yield* offeredIn(threads, id), CLOSED)
    }),
  )

  it.live('takes the reason for declining a request for no answer to a question', () =>
    Effect.gen(function* () {
      const { emit, id, threads } = yield* atWork
      const rest = { title: 'Run this?', detail: '', reason: null, options: ['accept', 'decline'] } as const
      const ask = (name: string) => {
        const item = question(name)
        const isThere = snapshotIs(threads, id, ({ items }) => items.some(({ id }) => id === item.id))
        return Effect.andThen(emit({ _tag: 'ItemUpdated', item }), isThere)
      }
      const decline = Effect.fnUntraced(function* (name: string, meanwhile: ReturnType<typeof ask> = Effect.void) {
        const approval = { _tag: 'Action', id: ApprovalId.make(name), ...rest } as const
        yield* emit({ _tag: 'ApprovalRequested', approval })
        yield* stateIs(threads, id, 'AwaitingApproval')
        yield* meanwhile
        yield* threads.respond(id, approval.id, { _tag: 'Refusal', because: name })
        const thread = yield* threads.findThread(id)
        const { items } = yield* snapshot(threads, id)
        const upTo = thread.queue.find(({ text }) => text === name)?.upTo
        return { upTo, open: askingIn(items, thread).map(({ id }) => id) }
      })
      yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 'Looking.') })
      assert.deepStrictEqual(yield* decline('Use pnpm.'), { upTo: ItemId.make('r'), open: [] })
      yield* ask('Which database?')
      assert.deepStrictEqual(yield* decline('Not now.'), {
        upTo: ItemId.make('r'),
        open: [ItemId.make('Which database?')],
      })
      yield* asksIs(threads, id, true)
      const both = [ItemId.make('Which database?'), ItemId.make('Which parts?')]
      assert.deepStrictEqual((yield* decline('Nor this.', ask('Which parts?'))).open, both)
      yield* asksIs(threads, id, true)
    }),
  )

  it.live('sends a message that the turn did not read once it ends, or its agent dies', () =>
    Effect.gen(function* () {
      const { calls, crash, emit, id, queueIs, threads } = yield* atWork
      yield* threads.queueMessage(id, say('b'), 'now')
      yield* emit(ended)
      yield* turnIs(calls, 'b')
      yield* queueIs('later')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, say('c'), 'now')
      yield* crash()
      yield* turnIs(calls, 'c')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'steer b', 'turn b', 'steer c', 'turn c'])
      yield* queueIs('later')
    }),
  )

  it.live('keeps a message that the turn did not read before Stop or a quit, and only that', () =>
    Effect.gen(function* () {
      const { calls, emit, id, launch, queueIs, quit, read, threads } = yield* atWork
      yield* threads.queueMessage(id, say('b'), 'now')
      yield* threads.queueMessage(id, say('c'), 'now')
      yield* threads.interrupt(id)
      yield* read('b')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* queueIs('c', 'later')
      // The user can change it again.
      assert.deepStrictEqual((yield* threadOf(threads, id))?.handed, [])
      yield* threads.sendQueued(id)
      yield* turnIs(calls, 'c')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, say('d'), 'now')
      yield* quit
      const again = yield* launch
      assert.deepStrictEqual(yield* queued(again.threads, id), ['d', 'later'])
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'steer b', 'steer c', 'interrupt', 'turn c', 'steer d'])
    }),
  )

  it.live('stops the turn as before when it can’t take a message, or waits for an answer', () =>
    Effect.gen(function* () {
      const { calls, emit, id, queueIs, steering, threads } = yield* atWork
      yield* threads.queueMessage(id, say('b'), 'now')
      const approval = { _tag: 'Action', id: ApprovalId.make('1'), title: '', detail: '', reason: null } as const
      yield* emit({ _tag: 'ApprovalRequested', approval: { ...approval, options: ['accept', 'decline'] } })
      yield* stateIs(threads, id, 'AwaitingApproval')
      yield* threads.queueMessage(id, say('c'), 'now')
      yield* threads.queueMessage(id, say('d'), 'now')
      yield* queueIs('b', 'c', 'd', 'later')
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'steer b', 'interrupt'])
      yield* emit(ended)
      yield* turnIs(calls, 'b')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      steering.works = false
      yield* threads.queueMessage(id, say('e'), 'now')
      yield* queueIs('c', 'd', 'e', 'later')
      assert.deepStrictEqual((yield* threadOf(threads, id))?.handed, [])
      assert.deepStrictEqual(turnsIn(calls).slice(3), ['turn b', 'interrupt'])
    }),
  )

  it.live('sends messages that can’t wait in their order, also those that an earlier turn left waiting', () =>
    Effect.gen(function* () {
      const { calls, emit, id, idOf, queueIs, steering, threads } = yield* atWork
      steering.works = false
      for (const text of ['b', 'c', 'd']) yield* threads.queueMessage(id, say(text), 'now')
      yield* emit(ended)
      yield* turnIs(calls, 'b')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      // They don't stop the turn that they waited for, but the next one does.
      assert.deepStrictEqual(turnsIn(calls), ['turn a', 'interrupt', 'turn b'])
      steering.works = true
      yield* threads.queueMessage(id, say('e'), 'now')
      yield* queueIs('c', 'd', 'e', 'later')
      assert.deepStrictEqual(turnsIn(calls).slice(3), ['interrupt'])
      // Taking back one that this turn isn't stopped for changes nothing.
      yield* threads.unqueueMessage(id, yield* idOf('c'))
      yield* emit(ended)
      yield* turnIs(calls, 'd')
      yield* queueIs('e', 'later')
      yield* emit(ended)
      yield* turnIs(calls, 'e')
      yield* emit(ended)
      yield* turnIs(calls, 'later')
    }),
  )

  it.live('sends the first message when the one that could not wait is taken back', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* threads.queueMessage(id, say('b'), 'now')
      const [second] = (yield* threadOf(threads, id))?.queue ?? []
      if (!second) return assert.fail('not queued')
      yield* threads.unqueueMessage(id, second.id)
      yield* Deferred.succeed(ready, undefined)
      yield* stateIs(threads, id, 'Running')
      assert.deepStrictEqual(turnsIn(calls), ['turn a'])
    }),
  )

  it.live('goes on with the queue after a turn that the agent began itself, also when the one before was stopped', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, say('b'), 'afterTurn')
      yield* emit(ended)
      yield* turnIs(calls, 'b')
    }),
  )

  it.live('keeps a queue that waits for the user through turns that began by themselves', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      for (const text of ['b', 'c']) yield* first.threads.queueMessage(id, say(text), 'afterTurn')
      yield* first.threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(first.threads, id, 'Idle')

      // The agent wakes, twice.
      for (const _ of [1, 2]) {
        yield* emit({ _tag: 'TurnStarted' })
        yield* stateIs(first.threads, id, 'Running')
        yield* emit(ended)
        yield* stateIs(first.threads, id, 'Idle')
      }
      // The app sends something, after Stop, a failure and a restart.
      yield* first.threads.sendTurn(id, 'later', [], 'later')
      yield* stateIs(first.threads, id, 'Running')
      yield* crash()
      yield* stateIs(first.threads, id, 'Failed')
      yield* first.threads.sendTurn(id, 'checked', [], 'check')
      yield* stateIs(first.threads, id, 'Running')
      yield* emit(ended)
      yield* stateIs(first.threads, id, 'Idle')
      yield* first.quit
      const { threads } = yield* launch
      yield* threads.sendTurn(id, 'later again', [], 'later')
      yield* stateIs(threads, id, 'Running')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      assert.deepStrictEqual(yield* queued(threads, id), ['b', 'c'])

      // The user is there.
      yield* threads.sendTurn(id, 'later still', [], 'later')
      yield* stateIs(threads, id, 'Running')
      yield* threads.queueMessage(id, say('d'), 'afterTurn')
      for (const text of ['b', 'c', 'd']) {
        yield* emit(ended)
        yield* turnIs(calls, text)
      }
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      const by = (yield* snapshot(threads, id)).items.flatMap(({ content }) =>
        content._tag === 'UserMessage' && content.by ? [content.by] : [],
      )
      assert.deepStrictEqual(by, ['check'])
    }),
  )

  it.live('counts a turn that the agent began itself as work, which can be finished or cut off', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      const finished = yield* first.threads.finished.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      for (const event of [ended, { _tag: 'TurnStarted' }, ended, { _tag: 'TurnStarted' }] as const) yield* emit(event)
      const since = (yield* snapshot(first.threads, id)).items[0]?.id
      const heard = yield* Fiber.join(finished).pipe(soon)
      assert.deepStrictEqual(heard, [
        { threadId: id, since, ended: 'done' },
        { threadId: id, since, ended: 'done' },
      ])
      yield* stateIs(first.threads, id, 'Running')
      yield* first.quit
      const { threads } = yield* launch
      const notice = (yield* snapshot(threads, id)).items.at(-1)
      assert.include(JSON.stringify(notice?.content), 'was quit while the agent was working')
    }),
  )

  it.live('tells the agent about messages that never reached it, with their images', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      const { images, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const image = yield* images.add(id, Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1').toString('base64'))
      for (const text of ['one', 'two']) {
        yield* threads.sendTurn(id, text, [image])
        yield* threads.interrupt(id)
        if (text === 'one') yield* Deferred.succeed(ready, undefined)
        yield* stateIs(threads, id, 'Idle')
      }
      yield* threads.sendTurn(id, 'two again')
      yield* stateIs(threads, id, 'Running')
      const sent = calls.at(-1) ?? ''
      assert.match(sent, /^turn <not_received>.*User: one\n<\/not_received> (news 0 )?two again \S+$/s)
      assert.include(sent, join(dir, 'images', id, image))
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.sendTurn(id, 'three')
      yield* turnIs(calls, 'three')
    }),
  )

  it.live('says nothing of a turn that the agent begins itself after Stop, until the user goes on', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const finished = yield* threads.finished.pipe(
        Stream.filter(({ ended }) => ended === 'done'),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* threads.sendTurn(id, 'one')
      yield* turnIs(calls, 'one')
      yield* emit({ _tag: 'TurnStarted' })
      yield* threads.interrupt(id)
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* emit({ _tag: 'TurnStarted' })
      yield* stateIs(threads, id, 'Running')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* threads.sendTurn(id, 'two')
      yield* turnIs(calls, 'two')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      const since = (yield* snapshot(threads, id)).items.find(({ content }) => JSON.stringify(content).includes('two'))
      assert.deepStrictEqual(yield* Fiber.join(finished).pipe(soon), [
        { threadId: id, since: since?.id, ended: 'done' },
      ])
    }),
  )

  it.live('tells the next agent about a message that the last one took but never began', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      yield* threads.sendTurn(id, 'two')
      yield* stateIs(threads, id, 'Running')
      assert.match(turnsIn(calls).at(-1) ?? '', /<not_received>.*User: one\n<\/not_received> two$/s)
      // One that has begun is in the conversation.
      yield* emit({ _tag: 'TurnStarted' })
      yield* Effect.sleep('50 millis')
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      yield* threads.sendTurn(id, 'three')
      yield* turnIs(calls, 'three')
    }),
  )

  it.live('says that the agent tries again until it goes on', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const retry = { _tag: 'Busy', attempt: 3, of: 10 } as const
      let read = 0
      const after = Effect.fnUntraced(function* (...events: ReadonlyArray<ProviderEvent>) {
        for (const event of events) yield* emit(event)
        const used = ++read
        yield* emit({ _tag: 'ContextUsed', context: { used, size: 100 } })
        yield* threads.workspace.pipe(
          Stream.takeUntil((w) => w.threads.find((t) => t.id === id)?.context?.used === used),
          Stream.runDrain,
        )
        return (yield* threadOf(threads, id))?.state
      })
      const [retrying, running] = [{ _tag: 'Running', retry }, { _tag: 'Running' }] as const
      // What runs in the background says nothing about it.
      const changed = { _tag: 'BackgroundChanged', tasks: [] } as const
      assert.deepEqual(yield* after({ _tag: 'Retrying', retry }, changed), retrying)
      assert.deepEqual(yield* after({ _tag: 'ItemUpdated', item: reply('running', '') }), running)
      assert.deepEqual(yield* after({ _tag: 'Retrying', retry }), retrying)
      assert.deepEqual(yield* after({ _tag: 'Retrying', retry: null }), running)
      assert.deepEqual(yield* after({ _tag: 'Retrying', retry }), retrying)
      assert.deepEqual(yield* after({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'x' }), running)
      yield* emit({ _tag: 'Retrying', retry })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      yield* emit({ _tag: 'Retrying', retry })
      assert.deepEqual(yield* after(), { _tag: 'Idle' })
    }),
  )

  it.live('rests until the wait of the agent is over, whatever comes meanwhile', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      let read = 0
      const after = Effect.fnUntraced(function* (event: ProviderEvent) {
        yield* emit(event)
        const used = ++read
        yield* emit({ _tag: 'ContextUsed', context: { used, size: 100 } })
        yield* threads.workspace.pipe(
          Stream.takeUntil((w) => w.threads.find((t) => t.id === id)?.context?.used === used),
          Stream.runDrain,
        )
        return (yield* threadOf(threads, id))?.state
      })
      const wait = (status: Item['status'], restsUntil?: number): ProviderEvent => ({
        _tag: 'ItemUpdated',
        item: {
          id: ItemId.make('w'),
          status,
          content: { _tag: 'Tool', name: 'Wait 10 minutes', input: '', output: '' },
        },
        ...(restsUntil !== undefined && { restsUntil }),
      })
      const until = Date.now() + 600_000
      const [resting, running] = [{ _tag: 'Running', retry: { _tag: 'Resting', until } }, { _tag: 'Running' }] as const
      assert.deepEqual(yield* after(wait('running', until)), resting)
      assert.deepEqual(yield* after({ _tag: 'ItemDelta', itemId: ItemId.make('r'), text: 'x' }), resting)
      assert.deepEqual(yield* after({ _tag: 'ItemUpdated', item: reply('running', '') }), resting)
      assert.deepEqual(yield* after({ _tag: 'Retrying', retry: null }), resting)
      assert.deepEqual(yield* after(wait('completed')), running)
      assert.deepEqual(yield* after({ ...wait('running', until) }), resting)
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      // Told late, it begins nothing.
      assert.deepEqual(yield* after(wait('completed')), { _tag: 'Idle' })
      yield* threads.sendTurn(id, 'b')
      yield* stateIs(threads, id, 'Running')
      assert.deepEqual(yield* after({ _tag: 'TurnStarted' }), running)
    }),
  )

  it.live('tells the next agent about a message whose agent died while the files were being saved', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const [repo, begun, go] = [join(dir, 'repo'), join(dir, 'begun'), join(dir, 'go')]
      mkdirSync(repo)
      execFileSync('git', ['init', '-q'], { cwd: repo })
      const who = ['-c', 'user.name=t', '-c', 'user.email=t@e']
      execFileSync('git', [...who, 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo })
      const wait = `touch '${begun}'; until test -e '${go}' || test ! -e '${dir}'; do sleep 0.02; done; cat`
      execFileSync('git', ['config', 'filter.wait.clean', wait], { cwd: repo })
      writeFileSync(join(repo, '.gitattributes'), 'a.txt filter=wait')
      writeFileSync(join(repo, 'a.txt'), 'a')
      const { threads } = yield* launch
      const id = yield* newThread(threads, repo)
      yield* threads.sendTurn(id, 'one')
      yield* Effect.repeat(Effect.sleep('20 millis'), { until: () => existsSync(begun) })
      yield* crash()
      yield* stateIs(threads, id, 'Failed')
      writeFileSync(go, '')
      yield* threads.sendTurn(id, 'two')
      yield* stateIs(threads, id, 'Running')
      assert.match(turnsIn(calls).join('|'), /^turn <not_received>.*User: one\n<\/not_received> two$/s)
    }),
  )

  it.live('gives a message to a new agent when the old one ends before it could get it', () =>
    Effect.gen(function* () {
      const { calls, checked, crash, dir, emit, launch, memory, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'one')
      yield* stateIs(threads, id, 'Running')
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      const sendSlowly = Effect.fnUntraced(function* (text: string, meanwhile: Effect.Effect<unknown, unknown>) {
        const slow = yield* Deferred.make<void>()
        memory.slow = slow
        const before = checked.length
        yield* threads.sendTurn(id, text)
        yield* Effect.repeat(Effect.sleep('5 millis'), { until: () => checked.length > before }).pipe(soon)
        yield* meanwhile
        memory.slow = null
        yield* Deferred.succeed(slow, undefined)
        yield* lastIs(calls, `turn ${text}`)
        yield* stateIs(threads, id, 'Running')
      })
      const closed = Effect.repeat(Effect.sleep('5 millis'), { until: () => calls.includes('closed') }).pipe(soon)
      yield* sendSlowly('two', Effect.andThen(crash(), closed))
      assert.deepStrictEqual(turnsIn(calls), ['turn one', 'turn two'])
      assert.lengthOf(
        calls.filter((call) => call.startsWith('start')),
        2,
      )
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')

      // Nor does a turn end with one that the agent had begun itself.
      const own = Effect.gen(function* () {
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit(ended)
        yield* emit({ _tag: 'Notice', text: 'by itself' })
        yield* snapshotIs(threads, id, ({ items }) => JSON.stringify(items).includes('by itself'))
      })
      yield* sendSlowly('three', own)
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      assert.notInclude(JSON.stringify((yield* snapshot(threads, id)).items), 'failed')
    }),
  )

  it.live('doesn’t end the turn of a message when the one before fails late', () =>
    Effect.gen(function* () {
      const { calls, crash, dir, emit, launch, ready, taking } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const slow = yield* Deferred.make<void, ProviderError>()
      taking.slow = slow
      yield* threads.sendTurn(id, 'one')
      yield* turnIs(calls, 'one')
      yield* threads.queueMessage(id, say('two'), 'now')
      yield* crash()
      yield* lastIs(
        calls,
        'turn <not_received>\nSent before this message, but it never reached you:\n\nUser: one\n</not_received> two',
      )
      yield* stateIs(threads, id, 'Running')
      yield* Deferred.fail(slow, new ProviderError({ message: 'refused late' }))
      yield* emit({ _tag: 'TurnStarted' })
      yield* emit({ _tag: 'ItemUpdated', item: reply('completed', 're: two') })
      yield* snapshotIs(threads, id, ({ items }) => items.at(-1)?.content._tag === 'AgentMessage')
      assert.strictEqual((yield* threadOf(threads, id))?.state._tag, 'Running')
      assert.notInclude(JSON.stringify((yield* snapshot(threads, id)).items), 'refused late')
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
    }),
  )

  it.live('keeps images with their thread, and gives the agent their files', () =>
    Effect.gen(function* () {
      const { calls, dir, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { images, threads } = yield* launch
      const [id, other] = [yield* newThread(threads, dir), yield* newThread(threads, dir)]
      const png = Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1').toString('base64')
      const image = yield* images.add(id, png)
      yield* images.add(other, png)
      assert.strictEqual(yield* images.read(id, image), `data:image/png;base64,${png}`)
      assert.include(yield* messageOf(images.read(other, image)), 'no longer there')
      assert.include(yield* messageOf(images.add(id, Buffer.from('<svg/>').toString('base64'))), 'not a PNG')

      yield* threads.sendTurn(id, '', [image])
      yield* stateIs(threads, id, 'Running')
      assert.include(calls, `turn  ${join(dir, 'images', id, image)}`)
      assert.deepStrictEqual((yield* snapshot(threads, id)).items[0]?.content, {
        _tag: 'UserMessage',
        text: '',
        images: [image],
      })
      const [message] = (yield* snapshot(threads, id)).items
      if (!message) return assert.fail('no message')
      const fork = yield* threads.forkThread(id, message.id)
      yield* threads.deleteThread(id)
      assert.isFalse(existsSync(join(dir, 'images', id)))
      assert.strictEqual(yield* images.read(fork.id, image), `data:image/png;base64,${png}`)
      yield* threads.deleteProject((yield* threads.addProject(dir)).id)
      assert.isFalse(existsSync(join(dir, 'images', other)))
    }),
  )

  it.live('hands the newest images over with the conversation, but not to a local model', () =>
    Effect.gen(function* () {
      const { calls, dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { accounts, images, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const add = images.add(id, Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1').toString('base64'))
      const all = yield* Effect.all(Array.from({ length: 7 }, () => add))
      const [first, gone, ...others] = all
      const own = others.pop()
      if (!first || !gone || !own) return assert.fail('no images')
      const paths = (ids: ReadonlyArray<string>) => ids.map((image) => join(dir, 'images', id, image)).join(' ')
      const say = Effect.fnUntraced(function* (text: string, added: ReadonlyArray<ImageId>) {
        yield* threads.sendTurn(id, text, added)
        yield* stateIs(threads, id, 'Running')
        yield* emit({ _tag: 'TurnStarted' })
        yield* emit({ _tag: 'ItemUpdated', item: { ...reply('completed', 'ok'), id: ItemId.make(text) } })
        yield* emit({ _tag: 'TurnEnded', failure: null })
        yield* stateIs(threads, id, 'Idle')
        return calls.findLast((call) => call.startsWith('turn')) ?? ''
      })
      const notices = Effect.map(snapshot(threads, id), ({ items }) =>
        items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : [])),
      )
      yield* say('one', [first, gone])
      yield* say('two', others)
      yield* say('again', [...others, own])
      yield* images.remove(id, gone)

      yield* threads.configureThread(id, CLAUDE, UNSET)
      const told = yield* say('three', [own])
      assert.include(told, 'User: one\n[images: 2, not included]')
      assert.include(told, 'User: two\n[images: 4, attached as number 1, 2, 3, 4]')
      assert.include(told, 'User: again\n[images: 5, attached as number 1, 2, 3, 4, 5]')
      assert.isTrue(told.endsWith(`three ${paths([...others, own])}`))
      assert.include((yield* notices).at(-1), 'It doesn’t get 2 of the images.')

      yield* threads.configureThread(id, AccountId.make('local'), UNSET)
      const local = yield* say('four', [])
      assert.isTrue(local.endsWith('four'))
      assert.include((yield* notices).at(-1), 'It doesn’t get 7 of the images.')

      // The text that names the images is cut off, but for the first message.
      yield* say('long '.repeat(12_100), [])
      yield* threads.configureThread(id, (yield* accounts.add('claude')).id, UNSET)
      const cut = yield* say('five', [own])
      assert.isTrue(cut.endsWith(`five ${paths([first, own])}`))
      assert.include((yield* notices).at(-1), 'It doesn’t get 5 of the images.')
    }),
  )

  it.live('keeps the newest images that the agent saw, and none that are not images', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { images, threads } = yield* launch
      const id = yield* newThread(threads, dir)
      const png = Buffer.from('\x89PNG\r\n\x1a\nrest', 'latin1').toString('base64')
      const own = yield* images.add(id, png)
      yield* threads.sendTurn(id, 'look', [own])
      yield* stateIs(threads, id, 'Running')
      const look = (name: string, seen: ReadonlyArray<string>) =>
        emit({
          _tag: 'ItemUpdated',
          item: {
            id: ItemId.make(name),
            status: 'completed',
            content: { _tag: 'Tool', name, input: '', output: '[image]' },
          },
          seen,
        })
      yield* look('nothing', [Buffer.from('<svg/>').toString('base64')])
      yield* look('first', [png, png])
      for (let nth = 0; nth < 19; nth++) yield* look(`later ${nth}`, [png])
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      const { items } = yield* snapshot(threads, id)
      const seenIn = (name: string) => {
        const content = items.find((item) => item.id === name)?.content
        return (content?._tag === 'Tool' && content.images) || []
      }
      assert.lengthOf(seenIn('nothing'), 0)
      const [oldest, next] = seenIn('first')
      if (!oldest || !next) return assert.fail('not kept')
      assert.include(yield* messageOf(images.read(id, oldest)), 'no longer there')
      assert.strictEqual(yield* images.read(id, next), `data:image/png;base64,${png}`)
      assert.strictEqual(yield* images.read(id, own), `data:image/png;base64,${png}`)
      yield* threads.deleteThread(id)
      assert.isFalse(existsSync(join(dir, 'images', id)))
    }),
  )

  it.live('leaves a plan as far as it got when the turn ends', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const { threads } = yield* launch
      const id = yield* newThread(threads, dir)
      yield* threads.sendTurn(id, 'a')
      yield* stateIs(threads, id, 'Running')
      const plan = { _tag: 'Plan', steps: [{ text: 'Look', status: 'running' }] } as const
      yield* emit({ _tag: 'ItemUpdated', item: { ...reply('running', ''), content: plan } })
      yield* emit(ended)
      yield* stateIs(threads, id, 'Idle')
      const last = (yield* snapshot(threads, id)).items.at(-1)
      assert.deepStrictEqual([last?.status, last?.content], ['completed', plan])
    }),
  )

  it.live('says of a workflow that the app quit in the middle of that it and its agents stopped', () =>
    Effect.gen(function* () {
      const { dir, emit, launch, ready } = yield* setup
      yield* Deferred.succeed(ready, undefined)
      const first = yield* launch
      const id = yield* newThread(first.threads, dir)
      yield* first.threads.sendTurn(id, 'a')
      yield* stateIs(first.threads, id, 'Running')
      const phase = { name: null, failed: [], running: [], waiting: [], done: ['one'], stopped: [] }
      const running = [{ name: 'two', since: 5 }]
      const phases = [{ ...phase, running, waiting: ['three'] }]
      const content = { _tag: 'Workflow', name: 'review', task: 'w', phases } as const
      yield* emit({ _tag: 'ItemUpdated', item: { ...reply('running', ''), content } })
      yield* snapshotIs(first.threads, id, ({ items }) => items.at(-1)?.content._tag === 'Workflow')
      yield* first.quit
      const { threads } = yield* launch
      const { items } = yield* snapshot(threads, id)
      const last = items.find(({ content }) => content._tag === 'Workflow')
      const left = { _tag: 'Workflow', name: 'review', phases: [{ ...phase, stopped: ['two', 'three'] }] }
      assert.deepStrictEqual([last?.status, last?.content], ['interrupted', left])
    }),
  )
})
