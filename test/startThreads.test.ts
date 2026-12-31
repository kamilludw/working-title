import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Layer, Option, Schedule, Scope, Stream } from 'effect'
import { Drivers, type ProviderDriver } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { layer as fakeDriver } from '../src/backend/fakeDriver.ts'
import { Images } from '../src/backend/Images.ts'
import { type Env, FolderEnv, LoginEnv } from '../src/backend/LoginEnv.ts'
import { neverRunHandlers } from '../src/backend/neverRun.ts'
import { Store } from '../src/backend/Store.ts'
import { startHandlers } from '../src/backend/start/handlers.ts'
import { Threads } from '../src/backend/Threads.ts'
import { worktreeHandlers } from '../src/backend/worktrees/handlers.ts'
import { isFromFork, markAsFork } from '../src/backend/worktrees/head.ts'
import { makeSetUp } from '../src/backend/worktrees/setUp.ts'
import {
  AccountId,
  askedAt,
  ItemId,
  isActive,
  type Message,
  PROVIDER_NAMES,
  type ProjectId,
  type Thread,
  type ThreadEvent,
  ThreadId,
  UNSET,
} from '../src/shared/domain.ts'
import { repliesIn } from '../src/shared/openQuestions.ts'
import type { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { pretending } from './agents.ts'
import { pageOf, rawPullRequest } from './fakeGh.ts'
import { asBefore } from './oldDatabase.ts'

const [CODEX, CLAUDE] = [AccountId.make('codex'), AccountId.make('claude')]
/** Only so that a wait for ever says where. One may take 37 starts of git, each of which can take a second on a busy Mac. */
const patiently = Effect.timeout('100 seconds')
const ASKING = { permission: 'ask', planning: false } as const

const makeFolder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'start-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)

/** The handlers on a database in `dir`, with a repo `shop` and a folder `plain` that is none. */
const launch = Effect.fnUntraced(function* (dir: string, agents: ReturnType<typeof pretending> = pretending(dir)) {
  const [shop, plain, bin] = [join(dir, 'shop'), join(dir, 'plain'), join(dir, 'bin')]
  const isFirst = !existsSync(shop)
  for (const folder of [shop, plain, bin]) mkdirSync(folder, { recursive: true })
  const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` } as Env
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd, encoding: 'utf8' }).trim()
  if (isFirst) {
    git(shop, 'init', '-qb', 'main')
    git(shop, 'commit', '-q', '--allow-empty', '-m', 'First')
  }
  /** Says `answer`, and keeps what it was asked. */
  const fakeGh = (answer: string) => {
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> ${dir}/asked\ncat <<'END'\n${answer}\nEND\n`)
    chmodSync(join(bin, 'gh'), 0o755)
  }
  /** The folders whose environment was asked for. */
  const choosing: Array<string> = []
  const shell = { answers: Effect.void as Effect.Effect<void> }
  const context = yield* Layer.build(
    Threads.layer.pipe(
      Layer.provideMerge(agents),
      Layer.provideMerge(Exec.layer),
      Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(env))),
      Layer.provideMerge(
        Layer.succeed(FolderEnv, (cwd) =>
          Effect.suspend(() => {
            choosing.push(cwd)
            return Effect.as(shell.answers, { NODE_FOR: cwd })
          }),
        ),
      ),
      Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
      Layer.fresh,
    ),
  )
  return yield* Effect.gen(function* () {
    const threads = yield* Threads
    const scope = yield* Scope.fork(yield* Effect.scope)
    const worktrees = yield* worktreeHandlers(yield* makeSetUp(join(dir, 'packages'))).pipe(Scope.provide(scope))
    const start = yield* startHandlers(worktrees.CreateWorktree, worktrees.MoveThread)
    const all = threads.workspace.pipe(
      Stream.runHead,
      Effect.map((workspace) => Option.getOrThrow(workspace).threads),
    )
    /** Waits until a thread is as wanted. */
    const until = (id: ThreadId, wanted: (thread: Thread) => boolean) =>
      threads.workspace.pipe(
        Stream.map((workspace) => workspace.threads.find((thread) => thread.id === id)),
        Stream.filter((thread) => thread !== undefined && wanted(thread)),
        Stream.runHead,
        Effect.map((thread) => Option.getOrThrow(thread) as Thread),
        patiently,
      )
    const answered = (id: ThreadId) => until(id, ({ context, state }) => context !== null && state._tag === 'Idle')
    const said = (id: ThreadId) =>
      threads.watch(id).pipe(
        Stream.runHead,
        Effect.map((event) => {
          const first = Option.getOrThrow(event)
          return first._tag !== 'Snapshot'
            ? []
            : first.items.flatMap(({ content }) => (content._tag === 'AgentMessage' ? [content.text] : []))
        }),
      )
    const notices = (id: ThreadId) =>
      threads.watch(id).pipe(
        Stream.runHead,
        Effect.map((event) => {
          const first = Option.getOrThrow(event)
          return first._tag !== 'Snapshot'
            ? []
            : first.items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
        }),
      )
    const never = yield* neverRunHandlers
    const groups = Effect.map(Stream.runHead(start.WatchGroups()), Option.getOrThrow)
    const othersOf = (id: ThreadId) =>
      Effect.map(groups, (all) => all.find((group) => group.includes(id))?.filter((it) => it !== id) ?? [])
    const partnerOf = (id: ThreadId) => Effect.map(othersOf(id), ([other]) => other ?? id)
    /** The other agent too at first, and both from then on. */
    const askBoth = Effect.fnUntraced(function* (threadId: ThreadId, message: Message) {
      if ((yield* othersOf(threadId)).length > 0) return yield* start.AskAll({ threadId, message })
      const { provider } = yield* threads.findThread(threadId)
      const accountId = provider === 'claude' ? CODEX : CLAUDE
      yield* start.Compare({ threadId, others: [{ accountId, settings: UNSET }], message, alone: false })
    })
    return {
      ...{ never, choosing, dir, shell, shop, plain, git, fakeGh, images: yield* Images, threads, worktrees, start },
      ...{
        all,
        until,
        answered,
        said,
        notices,
        groups,
        othersOf,
        partnerOf,
        askBoth,
        quit: Scope.close(scope, Exit.void),
      },
    }
  }).pipe(Effect.provideContext(context))
})
const setup = Effect.flatMap(makeFolder, launch)
const branchOf = (git: (cwd: string, ...args: ReadonlyArray<string>) => string, thread: Thread) =>
  thread.worktree && git(thread.worktree.path, 'branch', '--show-current')

const eventually = (is: () => boolean) =>
  Effect.sync(is).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }), patiently)

describe('a chat with a conversation', () => {
  type Config = Parameters<ProviderDriver['start']>[0]
  const start = Effect.fnUntraced(function* () {
    const dir = yield* makeFolder
    const starts: Array<Config> = []
    const spied = (driver: ProviderDriver): ProviderDriver => ({
      ...driver,
      start: (config) => {
        starts.push(config)
        return driver.start(config)
      },
    })
    const drivers = Effect.map(Drivers, ({ claude, codex, local }) => ({
      ...{ claude: spied(claude), codex: spied(codex), local: spied(local) },
    }))
    const app = yield* launch(dir, pretending(dir, Layer.effect(Drivers, drivers).pipe(Layer.provide(fakeDriver))))
    const { answered, git, shop, threads } = app
    writeFileSync(join(shop, 'price.txt'), 'one\n')
    git(shop, 'add', '.')
    git(shop, 'commit', '-qm', 'Price')
    git(shop, 'switch', '-qc', 'aside')
    git(shop, 'commit', '-q', '--allow-empty', '-m', 'Aside')
    const { id: projectId } = yield* threads.addProject(shop)
    const { id } = yield* threads.createThread(projectId)
    yield* threads.configureThread(id, CLAUDE, UNSET)
    yield* threads.setPermission(id, 'full')
    yield* threads.sendTurn(id, 'first')
    yield* answered(id)
    const goOn = (branch: string) => app.worktrees.CreateWorktree({ threadId: id, branch, from: id })
    return { ...app, id, starts, goOn }
  })

  it.live('goes on in a new worktree at the commit of its folder, where only what follows is undone', () =>
    Effect.gen(function* () {
      const { answered, git, goOn, id, notices, shop, starts, threads, until } = yield* start()
      yield* threads.sendTurn(id, 'serve')
      yield* until(id, ({ background, state }) => background.length > 0 && state._tag === 'Idle')
      yield* goOn('real')
      const { state, worktree } = yield* until(id, ({ worktree }) => worktree !== null)
      const folder = worktree?.path ?? ''
      assert.strictEqual(state._tag, 'Idle')
      assert.strictEqual(git(folder, 'rev-parse', 'real'), git(shop, 'rev-parse', 'aside'))
      const said = yield* Effect.repeat(notices(id), {
        until: (all) => all.some((it) => it.startsWith('Now works in')),
      })
      assert.include(said.join('\n'), 'Going to its worktree ended what was still running')
      assert.strictEqual(said.at(-1), 'Now works in shop-real. What came before can’t be undone from here.')

      yield* threads.sendTurn(id, 'write mine.txt')
      yield* answered(id)
      const { cwd, isFromElsewhere, resume } = starts.at(-1) ?? assert.fail('not started')
      assert.deepStrictEqual([cwd, isFromElsewhere, resume], [folder, true, 'fake-thread'])
      assert.deepStrictEqual([existsSync(join(folder, 'mine.txt')), existsSync(join(shop, 'mine.txt'))], [true, false])
      const [first] = yield* threads.watch(id).pipe(Stream.take(1), Stream.runCollect)
      const messages = (first?._tag === 'Snapshot' ? first.items : []).filter(
        ({ content }) => content._tag === 'UserMessage',
      )
      const [before, after] = [messages[0]?.id ?? ItemId.make(''), messages.at(-1)?.id ?? ItemId.make('')]
      assert.include((yield* Effect.flip(threads.previewRestore(id, before))).message, 'another folder')
      const { changes } = yield* threads.previewRestore(id, after)
      yield* threads.restoreFiles(id, after, changes)
      assert.isFalse(existsSync(join(folder, 'mine.txt')))
    }).pipe(Effect.scoped),
  )

  it.live('stays where it is with anything uncommitted, during a turn, and for a branch that is there', () =>
    Effect.gen(function* () {
      const { git, goOn, id, notices, shop, threads, until } = yield* start()
      writeFileSync(join(shop, 'new.txt'), 'new\n')
      assert.strictEqual((yield* Effect.flip(goOn('real'))).message, 'Commit or stash first.')
      rmSync(join(shop, 'new.txt'))
      writeFileSync(join(shop, 'price.txt'), 'two\n')
      assert.strictEqual((yield* Effect.flip(goOn('real'))).message, 'Commit or stash first.')
      git(shop, 'checkout', '-q', '.')
      // Its commits aren't those that the chat knows.
      yield* goOn('main')
      yield* Effect.repeat(notices(id), { until: (all) => all.some((it) => it.includes('main is there already')) })
      yield* threads.sendTurn(id, 'wait')
      yield* until(id, ({ state }) => state._tag === 'Running')
      assert.strictEqual((yield* Effect.flip(goOn('real'))).message, 'This chat is still working.')
      assert.isNull((yield* threads.findThread(id)).worktree)
      assert.lengthOf(git(shop, 'worktree', 'list').split('\n'), 1)
    }).pipe(Effect.scoped),
  )

  it.live('sends nothing on the way that waited for the user', () =>
    Effect.gen(function* () {
      const { goOn, id, said, threads, until } = yield* start()
      yield* threads.sendTurn(id, 'wait')
      yield* until(id, ({ state }) => state._tag === 'Running')
      yield* threads.queueMessage(id, { text: 'waited', images: [] }, 'afterTurn')
      yield* threads.interrupt(id)
      yield* until(id, ({ state }) => !isActive(state))
      yield* goOn('real')
      const { queue, state } = yield* until(id, ({ worktree }) => worktree !== null)
      assert.deepStrictEqual([queue.map(({ text }) => text), isActive(state)], [['waited'], false])

      yield* goOn('more')
      yield* threads.queueMessage(id, { text: 'sent meanwhile', images: [] }, 'afterTurn')
      const all = yield* Effect.repeat(said(id), {
        until: (all) => all.some((text) => text.includes('waited')),
        schedule: Schedule.spaced('20 millis'),
      }).pipe(patiently)
      assert.include(all.at(-2), 'sent meanwhile')
    }).pipe(Effect.scoped),
  )
})

describe('a second attempt in a new worktree', () => {
  /** A chat whose second message changed files, and one from that message. */
  const begin = Effect.fnUntraced(function* (app: Effect.Success<typeof setup>, account = CLAUDE) {
    const { answered, git, shop, threads } = app
    for (const name of ['changed.txt', 'deleted.txt']) writeFileSync(join(shop, name), 'old\n')
    git(shop, 'add', '.')
    git(shop, 'commit', '-qm', 'Old')
    const { id: projectId } = yield* threads.addProject(shop)
    const { id } = yield* threads.createThread(projectId)
    yield* threads.configureThread(id, account, UNSET)
    yield* threads.setPermission(id, 'full')
    yield* threads.sendTurn(id, 'first')
    yield* answered(id)
    writeFileSync(join(shop, 'changed.txt'), 'mine\n')
    rmSync(join(shop, 'deleted.txt'))
    writeFileSync(join(shop, 'new.txt'), 'mine\n')
    yield* threads.sendTurn(id, 'write attempt.txt')
    yield* answered(id)
    git(shop, 'add', '.')
    git(shop, 'commit', '-qm', 'Attempt')
    writeFileSync(join(shop, 'changed.txt'), 'later\n')
    const messages = Effect.map(Stream.runHead(threads.watch(id)), (first) =>
      (Option.getOrThrow(first) as Extract<ThreadEvent, { _tag: 'Snapshot' }>).items.filter(
        ({ content }) => content._tag === 'UserMessage',
      ),
    )
    const second = (yield* messages)[1]?.id ?? assert.fail('no message')
    const { id: again } = yield* threads.forkThread(id, second)
    return { first: id, second, again }
  })
  const filesIn = (folder: string) =>
    ['changed.txt', 'deleted.txt', 'new.txt', 'attempt.txt'].map((name) =>
      existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8').trim() : null,
    )

  for (const account of [CLAUDE, CODEX])
    it.live(`starts from the files before the message, with ${account} and without the first chat`, () =>
      Effect.gen(function* () {
        const app = yield* setup
        const { answered, git, said, shop, threads, until, worktrees } = app
        const { again, first, second } = yield* begin(app, account)
        assert.isTrue(yield* worktrees.HasStart({ threadId: again }))
        yield* threads.deleteThread(first)
        const status = git(shop, 'status', '--porcelain')
        yield* worktrees.CreateWorktree({ threadId: again, branch: 'again', from: again })
        const { worktree } = yield* until(again, ({ worktree }) => worktree !== null)
        const folder = worktree?.path ?? ''
        assert.deepStrictEqual(filesIn(folder), ['mine', null, 'mine', null])
        assert.strictEqual(git(folder, 'log', '-1', '--format=%s'), 'Old')
        assert.deepStrictEqual(filesIn(shop), ['later', null, 'mine', filesIn(shop)[3] ?? assert.fail()])
        assert.strictEqual(git(shop, 'status', '--porcelain'), status)

        yield* threads.sendTurn(again, 'instead')
        yield* answered(again)
        const told = (yield* said(again)).at(-1) ?? ''
        assert.include(told, '<files>\nThe files are as they were at this point, in a folder of their own.\n</files>')
        // Claude goes on with a copy of its conversation.
        assert.strictEqual(told.includes('User: first'), account === CODEX)
        assert.strictEqual(told.startsWith('Resumed'), account === CLAUDE)
        yield* threads.sendTurn(again, 'write attempt.txt')
        yield* answered(again)
        const last = Effect.map(Stream.runHead(threads.watch(again)), (first) =>
          (Option.getOrThrow(first) as Extract<ThreadEvent, { _tag: 'Snapshot' }>).items.findLast(
            ({ content }) => content._tag === 'UserMessage',
          ),
        )
        const message = (yield* last)?.id ?? second
        const { changes } = yield* threads.previewRestore(again, message)
        yield* threads.restoreFiles(again, message, changes)
        assert.deepStrictEqual(filesIn(folder), ['mine', null, 'mine', null])
        assert.strictEqual(git(shop, 'status', '--porcelain'), status)
      }).pipe(Effect.scoped),
    )

  it.live('starts at main when they were not kept, or when that is chosen', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { git, shop, threads, until, worktrees } = app
      const { again, first, second } = yield* begin(app)
      yield* worktrees.CreateWorktree({ threadId: again, branch: 'chosen', base: 'main' })
      const chosen = yield* until(again, ({ worktree }) => worktree !== null)
      assert.strictEqual(git(chosen.worktree?.path ?? '', 'log', '-1', '--format=%s'), 'Attempt')
      git(shop, 'update-ref', '-d', `refs/hearthside/${first}/${Buffer.from(second).toString('hex')}`)
      const { id: other } = yield* threads.forkThread(first, second)
      assert.isFalse(yield* worktrees.HasStart({ threadId: other }))
      yield* worktrees.CreateWorktree({ threadId: other, branch: 'other', from: other })
      const { worktree } = yield* until(other, ({ worktree }) => worktree !== null)
      assert.strictEqual(git(worktree?.path ?? '', 'log', '-1', '--format=%s'), 'Attempt')
      assert.strictEqual(git(worktree?.path ?? '', 'status', '--porcelain'), '')
    }).pipe(Effect.scoped),
  )

  it.live('takes a stranger’s code for that, also once the folder has other code', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { git, notices, shop, until, worktrees } = app
      git(shop, 'switch', '-qc', 'theirs')
      git(shop, 'config', 'branch.theirs.hearthside-fork', 'true')
      const { again } = yield* begin(app)
      git(shop, 'stash', '-q')
      git(shop, 'switch', '-q', 'main')
      yield* worktrees.CreateWorktree({ threadId: again, branch: 'again', from: again })
      yield* until(again, ({ worktree }) => worktree !== null)
      const said = yield* Effect.repeat(notices(again), { until: (all) => all.length > 0 })
      assert.include(said.join(), 'fork')
    }).pipe(Effect.scoped),
  )
})

describe('commands that never run', () => {
  it.live('are refused in the chats of their project, or in all, without a question', () =>
    Effect.gen(function* () {
      const { never, plain, shop, threads, until } = yield* setup
      const rules = Effect.map(Stream.runHead(never.WatchNeverRules()), Option.getOrThrow)
      const save = (projectId: ProjectId | null, command: string, id: NeverRuleId | null = null) =>
        never.SaveNeverRule({ id, projectId, command, instead: 'Ask me' })
      const [here, there] = [yield* threads.addProject(shop), yield* threads.addProject(plain)]
      const inShop = yield* threads.createThread(here.id)
      const elsewhere = yield* threads.createThread(there.id)
      /** What became of `pnpm format` in a chat: refused, or asked about. */
      const tried = Effect.fnUntraced(function* (id: ThreadId) {
        yield* threads.sendTurn(id, 'approve run pnpm format')
        // An answer that is still to come would be of the message before.
        yield* until(id, ({ state }) => isActive(state))
        const { state } = yield* until(id, ({ state }) => state._tag === 'AwaitingApproval' || state._tag === 'Idle')
        const [first] = yield* threads.watch(id).pipe(Stream.take(1), Stream.runCollect)
        const items = first?._tag === 'Snapshot' ? first.items : []
        const step = items.findLast(({ content }) => content._tag === 'Command')
        if (state._tag === 'Idle') return step?.content._tag === 'Command' ? step.content.output : null
        yield* threads.interrupt(id)
        yield* until(id, ({ state }) => state._tag === 'Idle')
        return 'asked'
      })
      const REFUSED = 'Your rule: never run “pnpm format”. Instead: Ask me. Nothing in this line ran.'

      assert.include((yield* Effect.flip(save(here.id, 'a && b'))).message, 'Write one command')
      yield* save(here.id, ' pnpm format ')
      assert.strictEqual(yield* tried(inShop.id), REFUSED)
      assert.strictEqual(yield* tried(elsewhere.id), 'asked')

      const [rule] = yield* rules
      if (!rule) return assert.fail('no rule')
      assert.strictEqual(rule.command, 'pnpm format')
      yield* save(null, 'pnpm format', rule.id)
      assert.lengthOf(yield* rules, 1)
      assert.strictEqual(yield* tried(elsewhere.id), REFUSED)

      yield* never.DeleteNeverRule({ id: rule.id })
      assert.strictEqual(yield* tried(inShop.id), 'asked')
    }).pipe(Effect.scoped),
  )
})

describe('forks', () => {
  const [OPUS, SOL] = [
    { accountId: CLAUDE, settings: { ...UNSET, model: 'opus' } },
    { accountId: CODEX, settings: { ...UNSET, model: 'sol' } },
  ]
  const say = (text: string) => ({ text, images: [] })
  type App = Effect.Success<typeof setup>
  /** A chat that has said something, and work in its folder that isn't committed. */
  const begin = Effect.fnUntraced(function* ({ answered, git, shop, threads }: App, account = CLAUDE) {
    writeFileSync(join(shop, 'price.txt'), 'one\n')
    git(shop, 'add', '.')
    git(shop, 'commit', '-qm', 'Price')
    const { id: projectId } = yield* threads.addProject(shop)
    const { id } = yield* threads.createThread(projectId)
    yield* threads.configureThread(id, account, UNSET)
    yield* threads.renameThread(id, 'Prices')
    yield* threads.sendTurn(id, 'first')
    yield* answered(id)
    writeFileSync(join(shop, 'price.txt'), 'two\n')
    writeFileSync(join(shop, 'new.txt'), 'new\n')
    return id
  })
  const until = Effect.fnUntraced(function* ({ said }: App, id: ThreadId, wanted: string) {
    return yield* Effect.repeat(said(id), {
      until: (all) => all.some((text) => text.includes(wanted)),
      schedule: Schedule.spaced('20 millis'),
    }).pipe(patiently)
  })
  const itemsOf = ({ threads }: App, id: ThreadId) =>
    threads.watch(id).pipe(
      Stream.runHead,
      Effect.map((first) => (Option.getOrThrow(first) as Extract<ThreadEvent, { _tag: 'Snapshot' }>).items),
    )

  for (const [main, rival] of [
    [CLAUDE, SOL],
    [CODEX, OPUS],
    [CLAUDE, OPUS],
  ] as const)
    it.live(`go on beside ${main} with ${rival.accountId}, and are merged into it`, () =>
      Effect.gen(function* () {
        const dir = yield* makeFolder
        const scope = yield* Scope.make()
        const app = yield* launch(dir).pipe(Scope.provide(scope))
        const { all, answered, git, othersOf, shop, start, threads } = app
        const one = yield* begin(app, main)
        const status = git(shop, 'status', '--porcelain')
        yield* start.Compare({ threadId: one, others: [rival], message: say('second'), alone: false })
        const [fork = one] = yield* othersOf(one)
        yield* until(app, one, 'second')
        const told = yield* until(app, fork, 'second')
        // It knows what was said, and has the files as they are.
        const name = PROVIDER_NAMES[(yield* threads.findThread(one)).provider]
        assert.include(told.at(-1) ?? '', `User: first\n\n${name}: Echo: first`)
        assert.match(told.at(-1) ?? '', /second$/)
        const { archived, title, worktree } = yield* answered(fork)
        assert.deepStrictEqual([archived, title], [false, 'Prices · fork'])
        const folder = worktree?.path ?? ''
        assert.strictEqual(readFileSync(join(folder, 'price.txt'), 'utf8'), 'two\n')
        assert.isTrue(existsSync(join(folder, 'new.txt')))
        assert.deepStrictEqual(
          [git(shop, 'status', '--porcelain'), (yield* threads.findThread(one)).worktree],
          [status, null],
        )
        // A new chat follows the main one.
        assert.strictEqual((yield* threads.createThread((yield* threads.findThread(one)).projectId)).account, main)

        writeFileSync(join(folder, 'price.txt'), 'three\n')
        assert.strictEqual(yield* start.MergeFork({ threadId: fork, model: 'Rival' }), one)
        assert.strictEqual(readFileSync(join(shop, 'price.txt'), 'utf8'), 'three\n')
        assert.deepStrictEqual(yield* othersOf(one), [])
        assert.isTrue((yield* all).find(({ id }) => id === fork)?.archived)
        const items = yield* itemsOf(app, one)
        const at = items.findIndex(({ content }) => content._tag === 'Merged')
        assert.deepInclude(items[at]?.content, { with: 'Rival', changes: [{ path: 'price.txt', kind: 'update' }] })
        assert.deepStrictEqual(
          items.slice(at + 1).map(({ content }) => content._tag),
          ['UserMessage', 'AgentMessage'],
        )
        const again = yield* Effect.flip(start.MergeFork({ threadId: fork, model: 'Rival' }))
        assert.strictEqual(again.message, 'The chat that this one came from is gone.')
        yield* Scope.close(scope, Exit.void)

        const later = yield* launch(dir)
        yield* later.threads.sendTurn(one, 'third')
        const heard = (yield* until(later, one, 'third')).at(-1) ?? ''
        assert.match(
          heard,
          /<earlier_conversation>\nWhile you were away.*merged a fork of this chat, in which Rival went on\. What it changed is in your folder now, not committed: price\.txt\..*User: second/s,
        )
        // Nothing that it knows itself, and its own answer isn't among it.
        assert.notInclude(heard, ': Echo: second\n')
        assert.strictEqual((yield* later.threads.findThread(one)).account, main)
        yield* later.answered(one)
        yield* later.threads.sendTurn(one, 'fourth')
        assert.notInclude((yield* until(later, one, 'fourth')).at(-1), 'merged a fork')

        const { changes } = yield* later.threads.previewRestore(one, items[at]?.id ?? ItemId.make(''))
        yield* later.answered(one)
        yield* later.threads.restoreFiles(one, items[at]?.id ?? ItemId.make(''), changes)
        assert.strictEqual(readFileSync(join(shop, 'price.txt'), 'utf8'), 'two\n')
      }).pipe(Effect.scoped),
    )

  it.live('can be made alone and without a message, also of a fork, and stay known', () =>
    Effect.gen(function* () {
      const dir = yield* makeFolder
      const scope = yield* Scope.make()
      const app = yield* launch(dir).pipe(Scope.provide(scope))
      const { all, git, groups, said, start, threads } = app
      const one = yield* begin(app)
      const make = (threadId: ThreadId) =>
        start
          .Compare({ threadId, others: [SOL], message: null, alone: true })
          .pipe(Effect.tap((id) => app.until(id, ({ worktree }) => worktree !== null)))
      const two = yield* make(one)
      assert.match(branchOf(git, yield* threads.findThread(two)) ?? '', /prices-sol$/)
      const three = yield* make(two)
      assert.deepStrictEqual([yield* groups, yield* said(two)], [[], ['Echo: first']])
      yield* Scope.close(scope, Exit.void)

      const later = yield* launch(dir)
      const forks = Effect.map(Stream.runHead(later.start.WatchForks()), Option.getOrThrow)
      assert.deepStrictEqual(
        (yield* forks).map(({ main, threadId }) => [threadId, main]),
        [
          [two, one],
          [three, two],
        ],
      )
      const folder = (yield* later.threads.findThread(three)).worktree?.path ?? ''
      writeFileSync(join(folder, 'late.txt'), '')
      assert.strictEqual(yield* later.start.MergeFork({ threadId: three, model: 'Sol' }), two)
      const { worktree } = yield* later.threads.findThread(two)
      assert.isTrue(existsSync(join(worktree?.path ?? '', 'late.txt')))
      assert.lengthOf(yield* all, 3)
      // Without the main chat it is a chat like any other.
      yield* later.threads.deleteThread(one)
      const gone = yield* Effect.flip(later.start.MergeFork({ threadId: two, model: 'Sol' }))
      assert.strictEqual(gone.message, 'The chat that this one came from is gone.')
    }).pipe(Effect.scoped),
  )

  it.live('wait until nobody works, and lose nothing when they can’t be merged', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, shop, start, threads } = app
      const one = yield* begin(app)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('go'), alone: true })
      const { worktree } = yield* answered(fork)
      const merging = start.MergeFork({ threadId: fork, model: 'Sol' })
      const refused = Effect.map(Effect.flip(merging), ({ message }) => message)
      yield* threads.sendTurn(one, 'wait')
      yield* app.until(one, ({ state }) => state._tag === 'Running')
      assert.strictEqual(yield* refused, '“Prices” is still working.')
      const busy = yield* Effect.flip(start.Compare({ threadId: one, others: [SOL], message: say('go'), alone: true }))
      assert.strictEqual(busy.message, 'This chat is still working.')
      yield* threads.interrupt(one)
      yield* app.until(one, ({ state }) => state._tag === 'Idle')
      yield* threads.sendTurn(fork, 'ask')
      yield* app.until(fork, ({ state }) => state._tag === 'AwaitingApproval')
      assert.strictEqual(yield* refused, '“Prices · fork” waits for your answer.')
      yield* threads.interrupt(fork)
      yield* app.until(fork, ({ state }) => state._tag === 'Idle')

      writeFileSync(join(worktree?.path ?? '', 'price.txt'), 'theirs\n')
      writeFileSync(join(shop, 'price.txt'), 'mine\n')
      const before = yield* itemsOf(app, one)
      assert.strictEqual(yield* refused, 'Both chats changed price.txt. Nothing was merged.')
      assert.deepStrictEqual(yield* itemsOf(app, one), before)
      for (const id of [one, fork]) {
        const { archived, state } = yield* threads.findThread(id)
        assert.deepStrictEqual([archived, state._tag], [false, 'Idle'])
      }
      writeFileSync(join(shop, 'price.txt'), 'two\n')
      yield* merging
      assert.strictEqual(readFileSync(join(shop, 'price.txt'), 'utf8'), 'theirs\n')
    }).pipe(Effect.scoped),
  )

  it.live('tell the agent of a merge with a message, not when it wakes by itself', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, start, threads } = app
      const one = yield* begin(app)
      yield* threads.sendTurn(one, 'wake a b')
      yield* until(app, one, 'For now.')
      yield* app.until(one, ({ background, state }) => background.length > 0 && state._tag === 'Idle')
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('aside'), alone: true })
      yield* answered(fork)
      yield* start.MergeFork({ threadId: fork, model: 'Sol' })
      yield* threads.stopTask(one, 'build')
      yield* until(app, one, 'Woke up.')
      yield* app.until(one, ({ state }) => state._tag === 'Idle')
      yield* threads.sendTurn(one, 'then')
      assert.include((yield* until(app, one, 'then')).at(-1), 'merged a fork')
    }).pipe(Effect.scoped),
  )

  it.live('answer what the main chat asked with what was said in them, and leave their own questions behind', () =>
    Effect.gen(function* () {
      const app = yield* launch(yield* makeFolder)
      const { start, threads } = app
      const asks = ({ state }: Thread) => state._tag === 'Idle' && askedAt(state) !== null
      const one = yield* begin(app, CLAUDE)
      yield* threads.sendTurn(one, 'write a.txt asks')
      yield* app.until(one, asks)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('second'), alone: true })
      yield* until(app, fork, 'second')
      yield* app.answered(fork)
      yield* threads.sendTurn(fork, 'write b.txt asks')
      yield* app.until(fork, asks)
      yield* start.MergeFork({ threadId: fork, model: 'Sol' })
      assert.isNull(askedAt((yield* threads.findThread(one)).state))
      assert.deepStrictEqual(repliesIn(yield* itemsOf(app, one), { queue: [], handed: [] }), [])
    }).pipe(Effect.scoped),
  )

  it.live('do not take the chat that they are merged into along to their folder', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, start, threads } = app
      const one = yield* begin(app)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: null, alone: true })
      const { worktree } = yield* app.until(fork, ({ worktree }) => worktree !== null)
      for (const text of ['hello', `elsewhere ${worktree?.path} b.txt`]) {
        yield* threads.sendTurn(fork, text)
        yield* answered(fork)
      }
      yield* start.MergeFork({ threadId: fork, model: 'Sol' })
      yield* threads.sendTurn(one, 'hello')
      yield* answered(one)
      const { moveLine, worktree: own } = yield* threads.findThread(one)
      assert.deepStrictEqual([moveLine, own], [null, null])
    }).pipe(Effect.scoped),
  )

  it.live('are not merged into a chat that is about to be deleted, unless that is undone', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { start, threads } = app
      const one = yield* begin(app)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('aside'), alone: true })
      yield* app.answered(fork)
      yield* threads.archive(one, 'leaving')
      const merging = start.MergeFork({ threadId: fork, model: 'Sol' })
      assert.strictEqual((yield* Effect.flip(merging)).message, 'The chat that this one came from is gone.')
      assert.isFalse((yield* threads.findThread(fork)).archived)
      yield* threads.archive(one, false)
      assert.strictEqual(yield* merging, one)
    }).pipe(Effect.scoped),
  )

  it.live('are not merged from a folder that they did not begin in', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { git, shop, start, worktrees } = app
      const one = yield* begin(app)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: null, alone: true })
      const first = yield* app.until(fork, ({ worktree }) => worktree !== null)
      yield* worktrees.CreateWorktree({ threadId: fork, branch: 'mine' })
      yield* app.until(fork, ({ worktree }) => worktree?.path !== first.worktree?.path)
      const status = git(shop, 'status', '--porcelain')
      const merging = start.MergeFork({ threadId: fork, model: 'Sol' })
      assert.strictEqual(
        (yield* Effect.flip(merging)).message,
        'This fork no longer works in the folder that it began in. Nothing was merged.',
      )
      assert.strictEqual(git(shop, 'status', '--porcelain'), status)
      assert.strictEqual(readFileSync(join(shop, 'price.txt'), 'utf8'), 'two\n')
      yield* worktrees.MoveThread({ threadId: fork, path: first.worktree?.path ?? null })
      yield* merging
      assert.strictEqual(git(shop, 'status', '--porcelain'), status)
    }).pipe(Effect.scoped),
  )

  it.live('are told of to an agent that has yet to copy its conversation', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, start, threads } = app
      const one = yield* begin(app)
      yield* threads.sendTurn(one, 'second')
      yield* until(app, one, 'second')
      yield* answered(one)
      const message = (yield* itemsOf(app, one)).findLast(({ content }) => content._tag === 'UserMessage')
      const { id: copy } = yield* threads.forkThread(one, message?.id ?? null)
      const fork = yield* start.Compare({ threadId: copy, others: [SOL], message: say('aside'), alone: true })
      yield* answered(fork)
      yield* start.MergeFork({ threadId: fork, model: 'Sol' })
      yield* threads.sendTurn(copy, 'then')
      const heard = (yield* until(app, copy, 'then')).at(-1) ?? ''
      assert.match(heard, /merged a fork.*User: aside/s)
      // That much is in the copy. After the line about the merge, the fork's agent repeats all that it was told.
      assert.notInclude(heard.split('merged a fork')[0], 'User: first')
      yield* answered(copy)
      yield* threads.sendTurn(copy, 'last')
      assert.notInclude((yield* until(app, copy, 'last')).at(-1), 'merged a fork')
    }).pipe(Effect.scoped),
  )

  it.live('share the folder of a repo without a commit', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, dir, git, start, threads } = app
      const empty = join(dir, 'empty')
      git(dir, 'init', '-qb', 'main', empty)
      const { id: projectId } = yield* threads.addProject(empty)
      const { id: one } = yield* threads.createThread(projectId)
      yield* threads.sendTurn(one, 'first')
      yield* answered(one)
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('go'), alone: true })
      assert.isNull((yield* answered(fork)).worktree)
      assert.strictEqual(yield* start.MergeFork({ threadId: fork, model: 'Sol' }), one)
    }).pipe(Effect.scoped),
  )

  it.live('share a folder that is no repo, where only the talk is merged', () =>
    Effect.gen(function* () {
      const app = yield* setup
      const { answered, othersOf, plain, start, threads } = app
      const { id: projectId } = yield* threads.addProject(plain)
      const { id: one } = yield* threads.createThread(projectId)
      yield* threads.setPermission(one, 'edit')
      yield* threads.sendTurn(one, 'first')
      yield* answered(one)
      const compare = start.Compare({ threadId: one, others: [SOL], message: say('go'), alone: false })
      assert.include((yield* Effect.flip(compare)).message, 'Both agents would change the same folder.')
      // Alone it changes nothing at the same time as another.
      const fork = yield* start.Compare({ threadId: one, others: [SOL], message: say('go'), alone: true })
      yield* answered(fork)
      yield* start.MergeFork({ threadId: fork, model: 'Sol' })
      const merged = (yield* itemsOf(app, one)).find(({ content }) => content._tag === 'Merged')
      assert.deepInclude(merged?.content, { changes: [] })
      assert.deepStrictEqual(yield* othersOf(one), [])
    }).pipe(Effect.scoped),
  )
})

describe('templates', () => {
  it.live('are for one project or for all, and go with their project', () =>
    Effect.gen(function* () {
      const { plain, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      const templates = Effect.map(Stream.runHead(start.WatchTemplates()), Option.getOrThrow)
      yield* start.SaveTemplate({ id: null, projectId: null, name: ' Review ', text: 'Review {{branch}}' })
      yield* start.SaveTemplate({ id: null, projectId, name: 'fix', text: 'Fix {{ticket}}' })
      const [fix, review] = yield* templates
      assert.deepStrictEqual([fix?.name, fix?.projectId, review?.name], ['fix', projectId, 'Review'])
      if (!fix || !review) return
      yield* start.SaveTemplate({ ...fix, projectId: null, name: 'zap' })
      assert.deepStrictEqual(
        (yield* templates).map(({ name, projectId }) => [name, projectId]),
        [
          ['Review', null],
          ['zap', null],
        ],
      )
      const empty = yield* Effect.flip(start.SaveTemplate({ ...fix, text: ' ' }))
      assert.strictEqual(empty.message, 'Write a message first.')
      yield* start.SaveTemplate({ ...fix, projectId })
      yield* threads.deleteProject(projectId)
      yield* start.DeleteTemplate({ id: review.id })
      assert.deepStrictEqual(yield* templates, [])
    }).pipe(Effect.scoped),
  )
})

describe('worktrees', () => {
  it.live('are merged as soon as GitHub says so, when it is about just one', () =>
    Effect.gen(function* () {
      const { fakeGh, git, shop, threads, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const path = `${shop}-two`
      git(shop, 'worktree', 'add', '-qb', 'two', path)
      git(path, 'commit', '-q', '--allow-empty', '-m', 'Work')
      writeFileSync(join(path, 'work.txt'), 'x')
      git(path, 'add', '.')
      git(path, 'commit', '-qm', 'More')
      git(shop, 'update-ref', 'refs/remotes/origin/main', 'main')
      const isMerged = (one: string | null) =>
        worktrees.InspectWorktrees({ projectId, path: one }).pipe(
          Stream.filter((found) => found.path === path),
          Stream.runHead,
          Effect.map((found) => Option.getOrThrow(found).state?.merged),
        )
      fakeGh('')
      assert.isFalse(yield* isMerged(null))
      fakeGh(git(path, 'rev-parse', 'HEAD'))
      // A list of many asks only now and then.
      assert.isFalse(yield* isMerged(null))
      assert.isTrue(yield* isMerged(path))
    }).pipe(Effect.scoped),
  )

  it.live('are compared with the branch they started from in every chat', () =>
    Effect.gen(function* () {
      const { dir, git, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      git(shop, 'update-ref', 'refs/remotes/origin/parent', 'HEAD')
      const path = join(dir, 'shop-child')
      git(shop, 'worktree', 'add', '-qb', 'child', path)
      git(shop, 'config', 'branch.child.gh-merge-base', 'parent')
      const worktree = { path, base: 'origin/parent' }
      const { id } = yield* worktrees.CreateThread({ projectId, path })
      assert.deepStrictEqual((yield* threads.findThread(id)).worktree, worktree)
      for (const none of [{}, { path: null }])
        assert.isNull((yield* worktrees.CreateThread({ projectId, ...none })).worktree)
      const moved = yield* threads.createThread(projectId)
      yield* worktrees.MoveThread({ threadId: moved.id, path })
      assert.deepStrictEqual((yield* until(moved.id, (thread) => thread.worktree !== null)).worktree, worktree)
    }).pipe(Effect.scoped),
  )

  it.live('stay while they are being set up, and can go after that', () =>
    Effect.gen(function* () {
      const { dir, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const [begun, ready] = [join(dir, 'begun'), join(dir, 'ready')]
      const command = `[ "$NODE_FOR" = "$PWD" ] && touch '${begun}'; while [ ! -e '${ready}' ]; do sleep 0.05; done`
      yield* worktrees.SetSetup({ projectId, command })
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      yield* Effect.sync(() => existsSync(begun)).pipe(
        Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }),
        patiently,
      )
      const path = `${shop}-two`
      const losing = { files: 0, commits: 0, repositories: 0 }
      const remove = worktrees.RemoveWorktree({ projectId, path, losing, deleteBranch: false })
      const { making } = Option.getOrThrow(yield* Stream.runHead(worktrees.WatchFolders()))
      assert.deepStrictEqual(making, [{ threadId: id, branch: 'two', step: 'Setting up', path }])
      assert.strictEqual((yield* Effect.flip(remove)).message, 'This worktree is still being made.')
      writeFileSync(ready, '')
      assert.strictEqual((yield* until(id, ({ worktree }) => worktree !== null)).worktree?.path, path)
      assert.isTrue(existsSync(path))
      yield* until(id, ({ state }) => state._tag === 'Idle')
      yield* Effect.flatMap(threads.isPreparing(id), (is) => (is ? Effect.fail('not yet') : Effect.void)).pipe(
        Effect.eventually,
      )
      const branchOf = Effect.map(threads.findThread(id), ({ worktree }) => worktree?.branch)
      writeFileSync(join(path, 'new.txt'), '')
      yield* Effect.flip(remove)
      assert.isUndefined(yield* branchOf)
      rmSync(join(path, 'new.txt'))
      yield* remove
      assert.isFalse(existsSync(path))
      // To know the ticket of a chat whose work is done.
      assert.strictEqual(yield* branchOf, 'two')
    }).pipe(Effect.scoped),
  )

  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  /** Leaves the number of its process in `file`, and never ends. */
  const hang = (file: string) => `echo $$ > '${file}.new'; mv '${file}.new' '${file}'; while :; do sleep 0.1; done`
  const pidIn = (file: string) => Number(readFileSync(file, 'utf8'))

  it.live('can be stopped while they are set up, and their message waits then', () =>
    Effect.gen(function* () {
      const { dir, notices, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const begun = join(dir, 'begun')
      yield* worktrees.SetSetup({ projectId, command: hang(begun) })
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.StopWorktree({ threadId: id })
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      yield* threads.queueMessage(id, { text: 'go', images: [] }, 'afterTurn')
      yield* eventually(() => existsSync(begun))
      yield* worktrees.StopWorktree({ threadId: id })
      const thread = yield* until(id, ({ worktree }) => worktree !== null)
      assert.isFalse(isAlive(pidIn(begun)))
      assert.strictEqual(thread.worktree?.path, `${shop}-two`)
      yield* Effect.sleep('200 millis')
      assert.deepStrictEqual(yield* notices(id), ['The setup command did not finish. It was stopped.'])
      const { queue, state } = yield* threads.findThread(id)
      assert.deepStrictEqual([state._tag, queue.map(({ text }) => text)], ['Idle', ['go']])
      yield* threads.sendQueued(id)
      yield* until(id, ({ queue }) => queue.length === 0)

      // Deleting the chat ends it too.
      const { id: other } = yield* threads.createThread(projectId)
      rmSync(begun)
      yield* worktrees.CreateWorktree({ threadId: other, branch: 'three' })
      yield* eventually(() => existsSync(begun))
      yield* threads.deleteThread(other)
      const pid = pidIn(begun)
      yield* eventually(() => !isAlive(pid))
    }).pipe(Effect.scoped),
  )

  it.live('begin with the npm packages of the last one, until the project has another setup or is deleted', () =>
    Effect.gen(function* () {
      const { dir, git, shop, threads, until, worktrees } = yield* setup
      const npm = [
        `echo "$*" >> '${dir}/asked'`,
        'case "$*" in *dry-run*) exit;; esac',
        'mkdir -p node_modules/left && touch node_modules/left/index.js',
        'cp package-lock.json node_modules/.package-lock.json',
      ]
      writeFileSync(join(dir, 'bin/npm'), `#!/bin/sh\n${npm.join('\n')}\n`, { mode: 0o755 })
      writeFileSync(join(shop, 'package.json'), '{}')
      writeFileSync(join(shop, 'package-lock.json'), '{"packages":{"node_modules/left":{"version":"1.0.0"}}}')
      git(shop, 'add', '.')
      git(shop, 'commit', '-qm', 'Packages')
      const { id: projectId } = yield* threads.addProject(shop)
      const make = Effect.fnUntraced(function* (branch: string) {
        const { id } = yield* threads.createThread(projectId)
        yield* worktrees.CreateWorktree({ threadId: id, branch })
        yield* until(id, ({ worktree }) => worktree !== null)
        yield* eventually(() => existsSync(join(`${shop}-${branch}`, 'done')))
      })
      const asked = () => readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n')
      const kept = join(dir, 'packages', projectId)
      yield* worktrees.SetSetup({ projectId, command: 'npm ci && touch done' })
      yield* make('one')
      yield* eventually(() => existsSync(join(kept, 'kept')))
      yield* make('two')
      const install = 'install --no-save --package-lock'
      const checked = 'ci --dry-run --ignore-scripts --no-audit'
      assert.deepStrictEqual(asked(), ['ci --ignore-scripts --no-audit', install, checked, install])
      yield* worktrees.SetSetup({ projectId, command: 'touch done' })
      yield* eventually(() => !existsSync(kept))

      yield* worktrees.SetSetup({ projectId, command: 'npm ci && touch done' })
      yield* make('three')
      yield* eventually(() => existsSync(join(kept, 'kept')))
      for (const { id } of (yield* threads.workspace.pipe(Stream.runHead, Effect.map(Option.getOrThrow))).threads)
        yield* threads.deleteThread(id)
      yield* threads.deleteProject(projectId)
      yield* eventually(() => !existsSync(kept))
    }).pipe(Effect.scoped),
  )

  it.live('can be stopped before their setup command has begun', () =>
    Effect.gen(function* () {
      const { choosing, dir, notices, shell, shop, threads, until, worktrees } = yield* setup
      shell.answers = Effect.sleep('1 second')
      const { id: projectId } = yield* threads.addProject(shop)
      const begun = join(dir, 'begun')
      yield* worktrees.SetSetup({ projectId, command: `touch '${begun}'` })
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      yield* threads.queueMessage(id, { text: 'go', images: [] }, 'afterTurn')
      yield* eventually(() => choosing.length > 0)
      yield* worktrees.StopWorktree({ threadId: id })
      yield* until(id, ({ worktree }) => worktree !== null)
      yield* Effect.sleep('200 millis')
      assert.deepStrictEqual(yield* notices(id), ['The setup command did not finish. It was stopped.'])
      assert.isFalse(existsSync(begun))
      assert.lengthOf((yield* threads.findThread(id)).queue, 1)
    }).pipe(Effect.scoped),
  )

  it.live('can be stopped while files are copied, and are set up then', () =>
    Effect.gen(function* () {
      const { dir, notices, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const begun = join(dir, 'begun')
      writeFileSync(join(dir, 'bin/osascript'), `#!/bin/sh\n${hang(begun)}\n`, { mode: 0o755 })
      writeFileSync(join(shop, '.gitignore'), 'node_modules\n')
      writeFileSync(join(shop, '.worktreeinclude'), 'node_modules/\n')
      mkdirSync(join(shop, 'node_modules'))
      writeFileSync(join(shop, 'node_modules/a.js'), '')
      yield* worktrees.SetSetup({ projectId, command: 'touch ready' })
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      yield* threads.queueMessage(id, { text: 'go', images: [] }, 'afterTurn')
      yield* eventually(() => existsSync(begun))
      yield* worktrees.StopWorktree({ threadId: id })
      yield* until(id, ({ worktree }) => worktree !== null)
      assert.isFalse(isAlive(pidIn(begun)))
      assert.isFalse(existsSync(`${shop}-two/node_modules`))
      assert.isTrue(existsSync(`${shop}-two/ready`))
      yield* Effect.sleep('200 millis')
      assert.deepStrictEqual(yield* notices(id), ['Could not copy what .worktreeinclude lists. It was stopped.'])
      assert.lengthOf((yield* threads.findThread(id)).queue, 1)
    }).pipe(Effect.scoped),
  )

  it.live('hold up no other project with a checkout hook that hangs, and stay when that is stopped', () =>
    Effect.gen(function* () {
      const { dir, git, notices, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const begun = join(dir, 'begun')
      writeFileSync(join(shop, '.git/hooks/post-checkout'), `#!/bin/sh\n${hang(begun)}\n`, { mode: 0o755 })
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      yield* threads.queueMessage(id, { text: 'go', images: [] }, 'afterTurn')
      yield* eventually(() => existsSync(begun))

      const elsewhere = join(dir, 'elsewhere')
      git(dir, 'init', '-qb', 'main', elsewhere)
      git(elsewhere, 'commit', '-q', '--allow-empty', '-m', 'First')
      const { id: other } = yield* threads.createThread((yield* threads.addProject(elsewhere)).id)
      yield* worktrees.CreateWorktree({ threadId: other, branch: 'two' })
      yield* until(other, ({ worktree }) => worktree !== null)

      yield* worktrees.StopWorktree({ threadId: id })
      const thread = yield* until(id, ({ worktree }) => worktree !== null)
      assert.strictEqual(branchOf(git, thread), 'two')
      assert.deepStrictEqual(yield* notices(id), ['The checkout hook did not finish. It was stopped.'])
      yield* Effect.sleep('200 millis')
      assert.lengthOf((yield* threads.findThread(id)).queue, 1)
    }).pipe(Effect.scoped),
  )
})

describe('chats for tickets', () => {
  it.live('go on where work on the ticket has begun', () =>
    Effect.gen(function* () {
      const { answered, dir, git, shop, start, threads, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const commit = (folder: string, name: string) => {
        writeFileSync(join(folder, name), name)
        git(folder, 'add', '.')
        git(folder, 'commit', '-qm', name)
      }
      const find = (...keys: ReadonlyArray<string>) => worktrees.FindTickets({ projectId, keys })
      const inFolder = join(dir, 'retry')
      git(shop, 'worktree', 'add', '-qb', 'feature/orch-42-retry', inFolder)
      commit(inFolder, 'retry')
      git(shop, 'branch', 'ORCH-42-older')
      git(shop, 'branch', 'ORCH-7-till')
      git(shop, 'checkout', '-qb', 'ORCH-9-done')
      commit(shop, 'done')
      git(shop, 'checkout', '-q', 'main')
      git(shop, 'merge', '-q', '--squash', 'ORCH-9-done')
      git(shop, 'commit', '-qm', 'Done')
      const retry = { key: 'ORCH-42', branch: 'feature/orch-42-retry', path: inFolder }
      const till = { key: 'ORCH-7', branch: 'ORCH-7-till', path: null }
      assert.deepStrictEqual(yield* find('ORCH-42', 'ORCH-4', 'ORCH-424', 'ORCH-9', 'ORCH-7'), [retry, till])

      const work = { projectId, accountId: CODEX, settings: UNSET, ...ASKING, title: 'Go on', text: 'go' }
      yield* worktrees.SetSetup({ projectId, command: 'touch set-up' })
      const id = yield* start.StartThread({ ...work, ...retry })
      assert.strictEqual((yield* answered(id)).worktree?.path, inFolder)
      assert.isFalse(existsSync(join(inFolder, 'set-up')))
      const other = yield* start.StartThread({ ...work, branch: till.branch })
      assert.strictEqual(branchOf(git, yield* answered(other)), 'ORCH-7-till')

      // Also while it is rebased, and in the project's own folder.
      writeFileSync(join(shop, 'retry'), 'other')
      git(shop, 'add', '.')
      git(shop, 'commit', '-qm', 'Other')
      assert.throws(() => git(inFolder, 'rebase', 'main'))
      assert.deepStrictEqual(yield* find('ORCH-42'), [retry])
      git(inFolder, 'rebase', '--abort')
      git(shop, 'checkout', '-qb', 'ORCH-5')
      assert.deepStrictEqual(yield* find('ORCH-5'), [{ key: 'ORCH-5', branch: 'ORCH-5', path: shop }])
      assert.isNull((yield* answered(yield* start.StartThread({ ...work, branch: 'ORCH-5', path: shop }))).worktree)

      rmSync(inFolder, { recursive: true })
      const { message } = yield* Effect.flip(start.StartThread({ ...work, ...retry }))
      assert.include(message, 'is not there any more')
      assert.deepStrictEqual(yield* find('ORCH-42'), [{ key: 'ORCH-42', branch: 'ORCH-42-older', path: null }])
    }).pipe(Effect.scoped),
  )

  it.live('are not begun anew when the folder of their worktree is gone', () =>
    Effect.gen(function* () {
      const { all, dir, git, shop, start, threads, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const folder = join(dir, 'retry')
      git(shop, 'worktree', 'add', '-qb', 'ORCH-42-retry', folder)
      git(folder, 'commit', '-q', '--allow-empty', '-m', 'Work')
      // One that is merged stays out as before.
      const done = join(dir, 'done')
      git(shop, 'worktree', 'add', '-qb', 'ORCH-7-done', done)
      writeFileSync(join(done, 'done'), 'done')
      git(done, 'add', '.')
      git(done, 'commit', '-qm', 'Done')
      git(shop, 'merge', '-q', '--squash', 'ORCH-7-done')
      git(shop, 'commit', '-qm', 'Done')
      for (const path of [folder, done]) rmSync(path, { recursive: true })
      const branch = 'ORCH-42-retry'
      const found = yield* worktrees.FindTickets({ projectId, keys: ['ORCH-42', 'ORCH-7'] })
      assert.deepStrictEqual(found, [{ key: 'ORCH-42', branch, path: null }])
      const work = { projectId, accountId: CODEX, settings: UNSET, ...ASKING, title: 'Retry', text: 'go' }
      const { message } = yield* Effect.flip(start.StartThread({ ...work, branch }))
      assert.include(message, 'whose folder is gone')
      assert.lengthOf(yield* all, 0)
    }).pipe(Effect.scoped),
  )

  it.live('are not sent to a branch that is still being prepared for another one', () =>
    Effect.gen(function* () {
      const { answered, dir, shop, start, threads, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const [begun, go] = [join(dir, 'begun'), join(dir, 'go')]
      yield* worktrees.SetSetup({ projectId, command: `touch '${begun}'; while [ ! -e '${go}' ]; do sleep 0.1; done` })
      const work = { projectId, accountId: CODEX, settings: UNSET, ...ASKING, title: 'Retry', text: 'go' }
      const id = yield* start.StartThread({ ...work, branch: 'ORCH-42-retry' })
      yield* eventually(() => existsSync(begun))
      const find = worktrees.FindTickets({ projectId, keys: ['ORCH-42'] })
      assert.deepStrictEqual(yield* find, [])
      writeFileSync(go, '')
      yield* answered(id)
      assert.deepStrictEqual(yield* find, [{ key: 'ORCH-42', branch: 'ORCH-42-retry', path: `${shop}-orch42` }])
    }).pipe(Effect.scoped),
  )

  it.live('get a worktree and wait for it with their message', () =>
    Effect.gen(function* () {
      const { all, answered, git, plain, said, shop, start, threads, until } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const settings = { ...UNSET, model: 'sol-5' }
      const work = {
        projectId,
        accountId: CODEX,
        settings,
        ...ASKING,
        title: 'ADPLAT-1 Fix it',
        branch: 'ADPLAT-1-fix-it',
      }
      const id = yield* start.StartThread({ ...work, text: 'Fix ADPLAT-1' })
      const thread = yield* answered(id)
      assert.strictEqual(thread.title, 'ADPLAT-1 Fix it')
      assert.deepStrictEqual([thread.account, thread.settings.model], [CODEX, 'sol-5'])
      assert.strictEqual(thread.worktree?.path, `${shop}-adplat1`)
      assert.strictEqual(branchOf(git, thread), 'ADPLAT-1-fix-it')
      assert.deepStrictEqual(yield* said(id), ['Echo: Fix ADPLAT-1'])

      // Nothing is left of one that can't start.
      const taken = yield* Effect.flip(start.StartThread({ ...work, text: null }))
      assert.strictEqual(taken.message, 'ADPLAT-1-fix-it is already open in shop-adplat1.')
      assert.lengthOf(yield* all, 1)

      const other = yield* start.StartThread({ ...work, branch: 'two', text: null })
      assert.deepStrictEqual((yield* until(other, ({ worktree }) => worktree !== null)).queue, [])
      assert.deepStrictEqual(yield* said(other), [])

      const folder = yield* threads.addProject(plain)
      const inPlain = yield* start.StartThread({ ...work, projectId: folder.id, text: 'hi' })
      assert.isNull((yield* answered(inPlain)).worktree)

      // As chosen, whatever the newest chat has, and before the message goes.
      const inFolder = { ...work, projectId: folder.id, text: 'settings' }
      const free = yield* start.StartThread({ ...inFolder, permission: 'full' })
      assert.strictEqual((yield* answered(free)).permission, 'full')
      assert.include((yield* said(free))[0], '"permission":"full"')
      const planned = yield* start.StartThread({ ...inFolder, planning: true })
      assert.deepInclude(yield* answered(planned), { permission: 'ask', planning: true })
      assert.deepStrictEqual(yield* said(planned), ['What do you think?'])
    }).pipe(Effect.scoped),
  )
  it.live('need a commit to start from, here or on the server', () =>
    Effect.gen(function* () {
      const { all, answered, askBoth, dir, git, shop, start, threads, worktrees } = yield* setup
      const empty = join(dir, 'empty')
      git(dir, 'init', '-qb', 'main', empty)
      const { id: projectId } = yield* threads.addProject(empty)
      const work = { projectId, accountId: CODEX, settings: UNSET, ...ASKING, title: 'A', branch: 'theirs', text: 'go' }
      const refusal =
        'This repo has no commits yet, and a worktree needs one. Make a first commit in Changes, or work in the project folder.'
      assert.strictEqual((yield* Effect.flip(start.StartThread(work))).message, refusal)
      assert.lengthOf(yield* all, 0)
      const { id } = yield* threads.createThread(projectId)
      const ask = askBoth(id, { text: 'go', images: [] })
      assert.strictEqual((yield* Effect.flip(ask)).message, refusal)
      assert.lengthOf(yield* all, 1)
      assert.strictEqual(
        (yield* Effect.flip(worktrees.CreateWorktree({ threadId: id, branch: 'new' }))).message,
        refusal,
      )
      assert.isFalse(existsSync(`${empty}-new`))

      git(shop, 'branch', 'theirs')
      git(empty, 'remote', 'add', 'origin', shop)
      assert.strictEqual(branchOf(git, yield* answered(yield* start.StartThread(work))), 'theirs')
      git(empty, 'fetch', '-q', 'origin')
      const later = yield* start.StartThread({ ...work, branch: 'mine' })
      assert.strictEqual(branchOf(git, yield* answered(later)), 'mine')
    }).pipe(Effect.scoped),
  )
  it.live('never share a branch that is still being made', () =>
    Effect.gen(function* () {
      const { all, shop, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const work = { projectId, accountId: CODEX, settings: UNSET, ...ASKING, title: 'A', branch: 'same', text: null }
      const ends = yield* Effect.all([start.StartThread(work), start.StartThread(work)].map(Effect.exit), {
        concurrency: 2,
      })
      assert.lengthOf(ends.filter(Exit.isSuccess), 1)
      assert.lengthOf(yield* all, 1)
    }).pipe(Effect.scoped),
  )
  it.live('ask gh about GitHub’s issues only, and fail only when asking again can help', () =>
    Effect.gen(function* () {
      const { dir, fakeGh, plain, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      const read = (url: string) => start.ReadIssue({ projectId, url })
      fakeGh('{"title":"Fix the price","body":"It is wrong"}')
      const url = 'https://github.com/acme/shop/issues/12'
      assert.deepStrictEqual(yield* read(url), { title: 'Fix the price', body: 'It is wrong' })
      assert.isNull(yield* read('--web'))
      assert.isNull(yield* read('https://acme.atlassian.net/browse/ADPLAT-1'))
      assert.strictEqual(readFileSync(join(dir, 'asked'), 'utf8'), `issue view --json=title,body -- ${url}\n`)
      fakeGh('not signed in')
      assert.isNull(yield* read(url))
      for (const [said, why] of [
        ['error connecting to api.github.com', 'GitHub can’t be reached.'],
        ['GraphQL: API rate limit exceeded for user ID 1.', 'GitHub got too many requests.'],
        ['HTTP 503: Service Unavailable', 'HTTP 503: Service Unavailable'],
      ]) {
        writeFileSync(join(dir, 'bin/gh'), `#!/bin/sh\necho "${said}" >&2; exit 1\n`)
        const { message } = yield* Effect.flip(read(url))
        assert.strictEqual(message, `Couldn’t read the issue: ${why}`)
      }
    }).pipe(Effect.scoped),
  )
})

describe('comparing', () => {
  it.live('leaves the next chat with the agent the user works with', () =>
    Effect.gen(function* () {
      const { answered, askBoth, partnerOf, plain, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      const { id } = yield* threads.createThread(projectId)
      yield* threads.configureThread(id, CLAUDE, UNSET)
      yield* askBoth(id, { text: 'go', images: [] })
      yield* Effect.all([answered(id), answered(yield* partnerOf(id))])
      assert.strictEqual((yield* threads.createThread(projectId)).account, CLAUDE)
    }).pipe(Effect.scoped),
  )

  it.live('leaves the next chat with the agent that was kept, whichever that is', () =>
    Effect.gen(function* () {
      const { askBoth, partnerOf, plain, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      for (const [mine, kept] of [
        [CLAUDE, CLAUDE],
        [CLAUDE, CODEX],
      ] as const) {
        const { id: one } = yield* threads.createThread(projectId)
        yield* threads.configureThread(one, mine, UNSET)
        yield* askBoth(one, { text: 'go', images: [] })
        const other = yield* partnerOf(one)
        yield* start.KeepThread({ threadId: kept === mine ? one : other })
        assert.strictEqual((yield* threads.createThread(projectId)).account, kept)
      }
    }).pipe(Effect.scoped),
  )

  it.live('gives both chats the same short name, but not one that the user has named', () =>
    Effect.gen(function* () {
      const { askBoth, partnerOf, plain, threads, until } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      const text = 'look at the prices of everything in the cart, and name it Check cart prices'
      const ask = Effect.fnUntraced(function* (name: string | null) {
        const { id: one } = yield* threads.createThread(projectId)
        if (name) yield* threads.renameThread(one, name)
        yield* askBoth(one, { text, images: [] })
        const other = yield* partnerOf(one)
        yield* until(other, ({ title }) => title === 'Check cart prices')
        return one
      })
      yield* until(yield* ask(null), ({ title }) => title === 'Check cart prices')
      assert.strictEqual((yield* threads.findThread(yield* ask('Mine'))).title, 'Mine')
    }).pipe(Effect.scoped),
  )

  it.live('names both while a worktree is still being made', () =>
    Effect.gen(function* () {
      const { answered, askBoth, dir, partnerOf, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const text = 'look at the prices of everything in the cart, and name it Check cart prices'
      const isNamed = ({ title }: Thread) => title === 'Check cart prices'
      for (const branch of [null, 'own']) {
        const { id: one } = yield* threads.createThread(projectId)
        if (branch) {
          yield* worktrees.SetSetup({ projectId, command: '' })
          yield* worktrees.CreateWorktree({ threadId: one, branch })
          yield* until(one, ({ worktree }) => worktree !== null)
        }
        const ready = join(dir, `ready-${branch}`)
        yield* worktrees.SetSetup({ projectId, command: `while [ ! -e '${ready}' ]; do sleep 0.05; done` })
        yield* askBoth(one, { text, images: [] })
        const other = yield* partnerOf(one)
        yield* Effect.all([until(one, isNamed), until(other, isNamed)])
        assert.isTrue(yield* threads.isPreparing(other))
        writeFileSync(ready, '')
        for (const id of [one, other]) assert.isTrue(isNamed(yield* answered(id)))
      }
    }).pipe(Effect.scoped),
  )

  it.live('gives each agent a worktree and the same message, until one is kept', () =>
    Effect.gen(function* () {
      const { all, answered, askBoth, git, groups, partnerOf, said, shop, start, threads, until } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      yield* start.SetBranchPattern({ projectId, pattern: ' try/{{slug}} ' })
      const { id: one } = yield* threads.createThread(projectId)
      yield* threads.configureThread(one, CLAUDE, UNSET)
      yield* threads.setPermission(one, 'edit')
      const ask = (text: string) => askBoth(one, { text, images: [] })
      yield* ask('Fix the price\nplease')
      const other = yield* partnerOf(one)
      const [first, second] = [yield* answered(one), yield* answered(other)]
      assert.deepStrictEqual([second.account, second.permission, second.title], [CODEX, 'edit', 'Fix the price'])
      assert.strictEqual(branchOf(git, first), 'try/fix-the-price-claude')
      assert.strictEqual(branchOf(git, second), 'try/fix-the-price-codex')
      for (const id of [one, other]) assert.deepStrictEqual(yield* said(id), ['Echo: Fix the price\nplease'])

      // From then on it is the same two.
      yield* ask('and tests')
      assert.lengthOf(yield* all, 2)
      for (const id of [one, other]) {
        // The fake agent uses as much for every turn.
        yield* until(id, ({ context, state }) => context?.used === 80_000 && state._tag === 'Idle')
        assert.include(yield* said(id), 'Echo: and tests')
      }

      assert.deepStrictEqual(yield* start.KeepThread({ threadId: other }), [one])
      assert.deepStrictEqual(yield* groups, [])
      assert.deepStrictEqual(
        (yield* all).filter(({ archived }) => archived).map(({ id }) => id),
        [one],
      )

      // The branches of the first time are left alone.
      const { id: again } = yield* threads.createThread(projectId)
      yield* threads.configureThread(again, CODEX, UNSET)
      yield* askBoth(again, { text: 'Fix the price', images: [] })
      assert.strictEqual(branchOf(git, yield* answered(again)), 'try/fix-the-price-codex-2')
    }).pipe(Effect.scoped),
  )
  it.live('never lets both change the same folder unasked', () =>
    Effect.gen(function* () {
      const { all, answered, askBoth, partnerOf, plain, shop, threads } = yield* setup
      mkdirSync(join(shop, 'app'))
      const refusal = 'Both agents would change the same folder. Choose Ask first or Plan first'
      for (const [folder, instead] of [
        [plain, '.'],
        [join(shop, 'app'), ', or add the repo’s top folder as the project.'],
      ] as const) {
        const { id: projectId } = yield* threads.addProject(folder)
        const { id: one } = yield* threads.createThread(projectId)
        const before = (yield* all).length
        const ask = askBoth(one, { text: 'go', images: [] })
        yield* threads.setPermission(one, 'edit')
        assert.strictEqual((yield* Effect.flip(ask)).message, `${refusal}${instead}`)
        assert.lengthOf(yield* all, before)

        yield* threads.setPlanning(one, true)
        yield* ask
        const other = yield* partnerOf(one)
        yield* Effect.all([answered(one), answered(other)])
        yield* threads.setPlanning(other, false)
        const { provider } = yield* threads.findThread(other)
        const inOther = ` in the chat with ${PROVIDER_NAMES[provider]}`
        assert.strictEqual((yield* Effect.flip(ask)).message, `${refusal}${inOther}${instead}`)
        yield* threads.setPlanning(one, false)
        assert.strictEqual((yield* Effect.flip(ask)).message, `${refusal} in both chats${instead}`)
        yield* threads.setPermission(one, 'ask')
        yield* threads.setPermission(other, 'ask')
        yield* ask
      }
    }).pipe(Effect.scoped),
  )
  it.live('takes another message while the worktrees are being made', () =>
    Effect.gen(function* () {
      const { answered, askBoth, dir, partnerOf, shop, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const ready = join(dir, 'ready')
      yield* worktrees.SetSetup({ projectId, command: `while [ ! -e '${ready}' ]; do sleep 0.05; done` })
      const { id: one } = yield* threads.createThread(projectId)
      yield* threads.setPermission(one, 'edit')
      const ask = (text: string) => askBoth(one, { text, images: [] })
      yield* ask('go')
      yield* ask('and tests')
      const other = yield* partnerOf(one)
      assert.lengthOf((yield* until(other, () => true)).queue, 2)
      writeFileSync(ready, '')
      yield* Effect.all([answered(one), answered(other)])
    }).pipe(Effect.scoped),
  )
  it.live('gives a stranger’s code neither secrets nor the setup command, also in the second folder', () =>
    Effect.gen(function* () {
      const { answered, askBoth, dir, partnerOf, shop, start, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      writeFileSync(join(shop, '.gitignore'), '.env\n')
      writeFileSync(join(shop, '.worktreeinclude'), '.env\n')
      writeFileSync(join(shop, '.env'), 'KEY=1\n')
      const one = yield* start.StartThread({
        ...{
          ...ASKING,
          projectId,
          accountId: CLAUDE,
          settings: UNSET,
          title: 'New chat',
          branch: 'theirs',
          text: null,
        },
      })
      const { worktree } = yield* until(one, ({ worktree }) => worktree !== null)
      assert.isTrue(existsSync(join(worktree?.path ?? '', '.env')))
      yield* Effect.promise(() => markAsFork(worktree?.path ?? ''))
      yield* worktrees.SetSetup({ projectId, command: `touch '${join(dir, 'ran')}'` })
      yield* askBoth(one, { text: 'go', images: [] })
      const other = (yield* answered(yield* partnerOf(one))).worktree?.path ?? ''
      assert.notStrictEqual(other, worktree?.path)
      assert.isTrue(yield* Effect.promise(() => isFromFork(other)))
      assert.deepStrictEqual([join(other, '.env'), join(dir, 'ran')].map(existsSync), [false, false])
    }).pipe(Effect.scoped),
  )
  it.live('says which virtualenv it did not copy', () =>
    Effect.gen(function* () {
      const { notices, shop, start, threads, until } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      for (const name of ['.gitignore', '.worktreeinclude']) writeFileSync(join(shop, name), '.venv\n')
      mkdirSync(join(shop, '.venv'))
      writeFileSync(join(shop, '.venv/pyvenv.cfg'), '')
      const id = yield* start.StartThread({
        ...{ ...ASKING, projectId, accountId: CLAUDE, settings: UNSET, title: 'New chat', branch: 'x', text: null },
      })
      yield* until(id, ({ worktree }) => worktree !== null)
      assert.deepStrictEqual(yield* notices(id), [
        'Left out .venv: a virtualenv can’t be copied. Let the setup command make it, such as uv sync.',
      ])
    }).pipe(Effect.scoped),
  )
  it.live('knows a stranger’s branch in a worktree without a mark', () =>
    Effect.gen(function* () {
      const { answered, askBoth, dir, git, notices, partnerOf, shop, threads, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      writeFileSync(join(shop, '.gitignore'), '.env\n')
      writeFileSync(join(shop, '.worktreeinclude'), '.env\n')
      writeFileSync(join(shop, '.env'), 'KEY=1\n')
      yield* worktrees.SetSetup({ projectId, command: `touch '${join(dir, 'ran')}'` })
      // As when somebody ran `gh pr checkout` in a worktree of their own.
      const path = join(dir, 'shop-own')
      git(shop, 'worktree', 'add', '-qb', 'pr-8', path)
      git(shop, 'config', 'branch.pr-8.merge', 'refs/pull/8/head')
      const { id } = yield* worktrees.CreateThread({ projectId, path })
      yield* askBoth(id, { text: 'go', images: [] })
      const other = yield* partnerOf(id)
      const folder = (yield* answered(other)).worktree?.path ?? ''
      assert.notStrictEqual(folder, path)
      assert.isTrue(yield* Effect.promise(() => isFromFork(folder)))
      assert.deepStrictEqual([join(folder, '.env'), join(dir, 'ran')].map(existsSync), [false, false])
      assert.isTrue((yield* notices(other)).some((text) => text.startsWith('Treated as from a fork')))
    }).pipe(Effect.scoped),
  )
  it.live('removes a worktree and its merged branch to the end when the app quits meanwhile', () =>
    Effect.gen(function* () {
      const { dir, fakeGh, git, quit, shop, start, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      fakeGh('')
      const id = yield* start.StartThread({
        ...{ ...ASKING, projectId, accountId: CLAUDE, settings: UNSET, title: 'New chat', branch: 'x', text: null },
      })
      const path = (yield* until(id, ({ worktree }) => worktree !== null)).worktree?.path ?? ''
      writeFileSync(join(path, 'a.txt'), '')
      git(path, 'add', '.')
      git(path, 'commit', '-qm', 'Work')
      git(shop, 'merge', '-q', 'x')
      const [begun, real] = [join(dir, 'begun'), execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()]
      // Has deleted `.git` when the quit comes.
      const slow = `case "$*" in *"worktree remove"*) mv '${path}/.git' '${dir}/kept'; touch '${begun}'; sleep 1; mv '${dir}/kept' '${path}/.git';; esac`
      writeFileSync(join(dir, 'bin/git'), `#!/bin/sh\n${slow}\nexec '${real}' "$@"\n`)
      chmodSync(join(dir, 'bin/git'), 0o755)
      const losing = { files: 0, commits: 0, repositories: 0 }
      const removing = yield* Effect.forkChild(
        worktrees.RemoveWorktree({ projectId, path, losing, deleteBranch: true }),
      )
      yield* eventually(() => existsSync(begun))
      yield* quit
      yield* Fiber.interrupt(removing)
      assert.isFalse(existsSync(path))
      assert.strictEqual(git(shop, 'worktree', 'list').split('\n').length, 1)
      assert.strictEqual(git(shop, 'branch', '--list', 'x'), '')
    }).pipe(Effect.scoped),
  )
  it.live('has a merged worktree go unseen a week after the last word there, and not before', () =>
    Effect.gen(function* () {
      const dir = yield* makeFolder
      const scope = yield* Scope.make()
      const { answered, fakeGh, git, plain, shop, threads, worktrees } = yield* launch(dir).pipe(Scope.provide(scope))
      fakeGh('')
      const { id: projectId } = yield* threads.addProject(shop)
      yield* threads.addProject(plain)
      const { id } = yield* threads.createThread(projectId)
      yield* worktrees.CreateWorktree({ threadId: id, branch: 'two' })
      const path = `${shop}-two`
      yield* threads.sendTurn(id, 'hello')
      yield* answered(id)
      const WEEK = 8 * 24 * 60 * 60_000
      const date = new Date(Date.now() - WEEK)
      const old = { ...process.env, GIT_COMMITTER_DATE: date.toISOString(), GIT_AUTHOR_DATE: date.toISOString() }
      const before = (cwd: string, ...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd, env: old })
      writeFileSync(join(path, 'two.txt'), 'two')
      git(path, 'add', '.')
      before(path, 'commit', '-qm', 'Two')
      git(shop, 'merge', '-q', '--squash', 'two')
      git(shop, 'commit', '-qm', 'Merged')
      // The app made it today, and so says the log. Someone who cut that off left the last line.
      const own = git(path, 'rev-parse', '--absolute-git-dir')
      const log = readFileSync(join(own, 'logs/HEAD'), 'utf8').trimEnd().split('\n')
      writeFileSync(join(own, 'logs/HEAD'), `${log.at(-1)}\n`)
      const rest = () => {
        for (const name of ['HEAD', 'index']) utimesSync(join(own, name), date, date)
      }
      rest()
      const losing = { files: 0, commits: 0, repositories: 0 }
      const unwatched = { projectId, path, losing, deleteBranch: false, unwatched: true } as const
      assert.strictEqual(yield* worktrees.WhyStays({ projectId, path }), 'It was used in the last week.')
      const { message } = yield* Effect.flip(worktrees.RemoveWorktree(unwatched))
      assert.strictEqual(message, `${path} stays. It was used in the last week.`)
      yield* Scope.close(scope, Exit.void)

      const db = new DatabaseSync(join(dir, 'data.db'))
      db.prepare('UPDATE items SET at = ?').run(date.getTime())
      db.prepare('UPDATE threads SET worked = NULL').run()
      db.close()
      const later = yield* launch(dir)
      const { worktrees: again } = later
      git(path, 'switch', '-qc', 'three')
      writeFileSync(join(path, 'three.txt'), 'three')
      git(path, 'add', '.')
      before(path, 'commit', '-qm', 'Three')
      rest()
      assert.isNull(yield* again.WhyStays({ projectId, path }))
      // Another branch by now, with work that isn't merged.
      assert.strictEqual(
        (yield* Effect.flip(again.RemoveWorktree(unwatched))).message,
        `${path} stays. It isn’t merged.`,
      )
      before(path, 'switch', '-q', 'two')
      rest()
      yield* later.threads.look([id], true)
      assert.strictEqual(
        (yield* Effect.flip(again.RemoveWorktree(unwatched))).message,
        `${path} stays. A chat there is open.`,
      )
      yield* later.threads.look([], true)
      yield* again.RemoveWorktree(unwatched)
      assert.isFalse(existsSync(path))
      assert.strictEqual(git(shop, 'branch', '--list', 'two'), 'two')
      // “New worktree…” with that name brings it back.
      assert.strictEqual((yield* later.threads.findThread(id)).worktree?.branch, 'two')
    }).pipe(Effect.scoped),
  )
  it.live('does not set up a stranger’s branch that came while the worktree was made', () =>
    Effect.gen(function* () {
      const { choosing, dir, notices, shop, start, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const hook = join(shop, '.git/hooks/post-checkout')
      writeFileSync(hook, '#!/bin/sh\ngit config branch.x.merge refs/pull/7/head\n')
      chmodSync(hook, 0o755)
      yield* worktrees.SetSetup({ projectId, command: `touch '${join(dir, 'ran')}'` })
      const id = yield* start.StartThread({
        ...{ ...ASKING, projectId, accountId: CLAUDE, settings: UNSET, title: 'New chat', branch: 'x', text: null },
      })
      yield* until(id, ({ worktree }) => worktree !== null)
      assert.isFalse(existsSync(join(dir, 'ran')))
      assert.deepStrictEqual(choosing, [])
      assert.deepStrictEqual(yield* notices(id), [
        'A fork’s branch is checked out here now, so the setup command did not run.',
      ])
    }).pipe(Effect.scoped),
  )
  it.live('sets up a pull request of the repo whose branch is gone, unless a stranger’s came there', () =>
    Effect.gen(function* () {
      const { dir, fakeGh, git, notices, shop, threads, until, worktrees } = yield* setup
      git(dir, 'init', '-q', '--bare', 'remote.git')
      git(shop, 'remote', 'add', 'origin', join(dir, 'remote.git'))
      git(shop, 'push', '-q', 'origin', 'main', 'main:refs/pull/9/head', 'main:refs/pull/10/head')
      git(shop, 'branch', 'theirs')
      git(shop, 'config', 'branch.theirs.merge', 'refs/pull/8/head')
      const hook = join(shop, '.git/hooks/post-checkout')
      writeFileSync(hook, '#!/bin/sh\n[ "$(git branch --show-current)" != pr-10-basket ] || git checkout -q theirs\n')
      chmodSync(hook, 0o755)
      const { id: projectId } = yield* threads.addProject(shop)
      const ran = join(dir, 'ran')
      yield* worktrees.SetSetup({ projectId, command: `touch '${ran}'` })
      const review = Effect.fnUntraced(function* (number: number) {
        const repository = {
          ...{ defaultBranchRef: { name: 'main' }, pullRequestTemplates: [], viewerPermission: 'WRITE' },
          ...{ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true },
          ...{ viewerDefaultMergeMethod: 'SQUASH', pullRequest: pageOf(rawPullRequest({ number, state: 'MERGED' })) },
        }
        fakeGh(JSON.stringify({ url: 'https://github.com/acme/shop', data: { repository } }))
        const { id } = (yield* worktrees.ReviewPullRequest({ projectId, number })).thread
        yield* until(id, ({ worktree }) => worktree !== null)
        return [existsSync(ran), yield* notices(id)]
      })
      assert.deepStrictEqual(yield* review(9), [true, []])
      rmSync(ran)
      assert.deepStrictEqual(yield* review(10), [
        false,
        ['A fork’s branch is checked out here now, so the setup command did not run.'],
      ])
    }).pipe(Effect.scoped),
  )
  it.live('knows a stranger’s branch again when its first folder is gone', () =>
    Effect.gen(function* () {
      const { dir, git, shop, start, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const hook = join(shop, '.hooks/post-checkout')
      mkdirSync(join(shop, '.hooks'))
      writeFileSync(hook, `#!/bin/sh\ntouch '${dir}/hook-ran'\n`)
      chmodSync(hook, 0o755)
      writeFileSync(join(shop, '.gitignore'), '.env\n')
      git(shop, 'add', '.')
      git(shop, 'commit', '-qm', 'Hooks')
      git(shop, 'config', 'core.hooksPath', '.hooks')
      writeFileSync(join(shop, '.worktreeinclude'), '.env\n')
      writeFileSync(join(shop, '.env'), 'KEY=1\n')
      yield* worktrees.SetSetup({ projectId, command: `touch '${dir}/setup-ran'` })
      for (const branch of ['pr-7-theirs', 'patch', 'mine']) git(shop, 'branch', branch)
      git(shop, 'config', 'branch.pr-7-theirs.merge', 'refs/pull/7/head')
      // As `gh pr checkout` notes it when you may push to the fork.
      git(shop, 'config', 'branch.patch.remote', 'https://github.com/stranger/shop.git')
      git(shop, 'config', 'branch.patch.merge', 'refs/heads/patch')
      const open = Effect.fnUntraced(function* (branch: string) {
        const id = yield* start.StartThread({
          ...{ ...ASKING, projectId, accountId: CLAUDE, settings: UNSET, title: 'New chat', branch, text: null },
        })
        const { worktree } = yield* until(id, ({ worktree }) => worktree !== null)
        const path = worktree?.path ?? ''
        return [
          yield* Effect.promise(() => isFromFork(path)),
          ...[join(path, '.env'), join(dir, 'hook-ran'), join(dir, 'setup-ran')].map(existsSync),
        ]
      })
      for (const branch of ['pr-7-theirs', 'patch'])
        assert.deepStrictEqual(yield* open(branch), [true, false, false, false])
      assert.deepStrictEqual(yield* open('mine'), [false, true, true, true])
    }).pipe(Effect.scoped),
  )
  it.live('sends to neither when one can’t get it', () =>
    Effect.gen(function* () {
      const { answered, askBoth, partnerOf, said, shop, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const { id: one } = yield* threads.createThread(projectId)
      const ask = (text: string) => askBoth(one, { text, images: [] })
      yield* ask('go')
      const other = yield* partnerOf(one)
      yield* answered(one)
      const { worktree } = yield* answered(other)
      rmSync(worktree?.path ?? '', { recursive: true })
      assert.include((yield* Effect.flip(ask('again'))).message, 'folder is gone')
      assert.strictEqual((yield* threads.findThread(one)).state._tag, 'Idle')
      assert.deepStrictEqual(yield* said(one), ['Echo: go'])
    }).pipe(Effect.scoped),
  )
  it.live('leaves the other one archived when its worktree is only ready later', () =>
    Effect.gen(function* () {
      const { askBoth, dir, partnerOf, shop, start, threads, until, worktrees } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const ready = join(dir, 'ready')
      yield* worktrees.SetSetup({ projectId, command: `while [ ! -e '${ready}' ]; do sleep 0.05; done` })
      const { id: one } = yield* threads.createThread(projectId)
      yield* askBoth(one, { text: 'go', images: [] })
      const other = yield* partnerOf(one)
      yield* start.KeepThread({ threadId: one })
      writeFileSync(ready, '')
      yield* until(other, ({ worktree }) => worktree !== null)
      // As long as the kept one takes to answer, the other had to start too.
      yield* until(one, ({ context }) => context !== null)
      const thread = yield* until(other, ({ state }) => state._tag === 'Idle')
      assert.deepStrictEqual([thread.archived, thread.queue.length], [true, 1])
    }).pipe(Effect.scoped),
  )
  it.live('starts the second where the first one’s own worktree is, and needs no repo', () =>
    Effect.gen(function* () {
      const { answered, askBoth, git, images, partnerOf, plain, shop, start, threads, until } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const settings = UNSET
      const one = yield* start.StartThread({
        ...{ ...ASKING, projectId, accountId: CLAUDE, settings, title: 'New chat', branch: 'mine', text: null },
      })
      const { worktree } = yield* until(one, ({ worktree }) => worktree !== null)
      git(worktree?.path ?? '', 'commit', '-q', '--allow-empty', '-m', 'Second')
      yield* askBoth(one, { text: 'go', images: [] })
      const other = yield* answered(yield* partnerOf(one))
      assert.strictEqual(git(other.worktree?.path ?? '', 'log', '-1', '--format=%s'), 'Second')
      assert.strictEqual((yield* answered(one)).worktree?.path, worktree?.path)

      const folder = yield* threads.addProject(plain)
      const { id } = yield* threads.createThread(folder.id)
      yield* threads.setPlanning(id, true)
      const image = yield* images.add(id, Buffer.from('89504e470d0a1a0a00', 'hex').toString('base64'))
      yield* askBoth(id, { text: 'go', images: [image] })
      const partner = yield* partnerOf(id)
      assert.strictEqual(yield* images.read(partner, image), yield* images.read(id, image))
      const { planning, worktree: none } = yield* answered(partner)
      assert.deepStrictEqual([planning, none], [true, null])
      // A deleted one takes its pair along.
      yield* threads.deleteThread(partner)
      const gone = yield* Effect.flip(start.KeepThread({ threadId: id }))
      assert.strictEqual(gone.message, 'This chat is no longer compared with another one.')
    }).pipe(Effect.scoped),
  )
  it.live('asks several models, also of one agent, and archives all but the one that is kept', () =>
    Effect.gen(function* () {
      const { all, answered, git, groups, othersOf, said, shop, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(shop)
      const { id: one } = yield* threads.createThread(projectId)
      yield* threads.configureThread(one, CLAUDE, { ...UNSET, model: 'opus', effort: 'high' })
      const opus = { ...UNSET, model: 'opus', effort: 'low', speed: 'fast', ultracode: true }
      yield* start.Compare({
        threadId: one,
        others: [
          { accountId: CLAUDE, settings: opus },
          { accountId: CODEX, settings: { ...UNSET, model: 'sol-5', effort: 'persistent' } },
        ],
        message: { text: 'Fix it', images: [] },
        alone: false,
      })
      const [low = one, sol = one] = yield* othersOf(one)
      assert.deepStrictEqual(yield* groups, [[one, low, sol]])
      const sides = yield* Effect.all([one, low, sol].map(answered))
      assert.deepStrictEqual(
        sides.map((side) => branchOf(git, side)?.replace(/^.*fix-it-/, '')),
        ['opus-high', 'opus-low', 'sol-5'],
      )
      // What costs extra is off, but for an effort, which is chosen for each.
      assert.deepStrictEqual(sides[1]?.settings, { ...opus, speed: null, ultracode: null })
      assert.strictEqual(sides[2]?.settings.effort, 'persistent')
      const message = { text: 'and tests', images: [] }
      const more = yield* Effect.flip(
        start.Compare({ threadId: one, others: [{ accountId: CODEX, settings: UNSET }], message, alone: false }),
      )
      assert.strictEqual(more.message, 'This chat is already compared with another one.')

      yield* start.AskAll({ threadId: sol, message })
      for (const id of [one, low, sol])
        yield* Effect.repeat(said(id), {
          until: (all) => all.includes('Echo: and tests'),
          schedule: Schedule.spaced('20 millis'),
        }).pipe(patiently)
      yield* Effect.all([one, low, sol].map(answered))
      assert.deepStrictEqual(yield* start.KeepThread({ threadId: low }), [one, sol])
      assert.deepStrictEqual(
        (yield* all).flatMap(({ archived, id }) => (archived ? [] : [id])),
        [low],
      )
      assert.strictEqual((yield* threads.createThread(projectId)).settings.effort, 'low')
    }).pipe(Effect.scoped),
  )
  it.live('goes on with the others when one is deleted, and ends with the last but one', () =>
    Effect.gen(function* () {
      const { answered, groups, othersOf, plain, start, threads } = yield* setup
      const { id: projectId } = yield* threads.addProject(plain)
      const { id: one } = yield* threads.createThread(projectId)
      const rival = { accountId: CODEX, settings: UNSET }
      const message = { text: 'go', images: [] }
      const tooMany = start.Compare({ threadId: one, others: [rival, rival, rival, rival], message, alone: false })
      assert.strictEqual((yield* Effect.flip(tooMany)).message, 'At most 4 can be compared.')
      yield* start.Compare({ threadId: one, others: [rival, rival], message, alone: false })
      const [two = one, three = one] = yield* othersOf(one)
      yield* Effect.all([one, two, three].map(answered))
      yield* threads.setPermission(two, 'edit')
      yield* threads.setPermission(three, 'edit')
      assert.strictEqual(
        (yield* Effect.flip(start.AskAll({ threadId: one, message }))).message,
        'Several agents would change the same folder. Choose Ask first or Plan first in all chats.',
      )
      yield* threads.setPermission(two, 'ask')
      yield* threads.setPermission(three, 'ask')
      yield* threads.deleteThread(one)
      yield* start.AskAll({ threadId: two, message })
      yield* threads.deleteThread(three)
      const gone = yield* Effect.flip(start.AskAll({ threadId: two, message }))
      assert.strictEqual(gone.message, 'This chat is no longer compared with another one.')
      assert.lengthOf(yield* groups, 1)
    }).pipe(Effect.scoped),
  )
  it.live('has the pairs of older builds as groups', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'start-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const file = join(dir, 'data.db')
      const asides = Effect.provide(
        Effect.flatMap(Store, (store) => store.asides),
        Layer.fresh(Store.layer(file)),
      )
      yield* asides
      asBefore(file, (db) =>
        db.exec(`INSERT INTO projects (id, name, path) VALUES ('p', 'p', '/p');
          INSERT INTO threads (id, projectId, title) VALUES ('one', 'p', 'a'), ('other', 'p', 'a'), ('third', 'p', 'a');
          INSERT INTO pairs VALUES ('one', 'other')`),
      )
      assert.deepStrictEqual(yield* asides, [ThreadId.make('other')])
      const db = new DatabaseSync(file)
      const rows = db.prepare('SELECT threadId, groupId FROM compared ORDER BY position').all()
      db.close()
      assert.deepStrictEqual(
        rows.map((row) => ({ ...row })),
        ['one', 'other'].map((threadId) => ({ threadId, groupId: 'one' })),
      )
    }).pipe(Effect.scoped),
  )
})
