import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Context, Effect, Exit, Layer, Option, Scope, Stream } from 'effect'
import * as Announcements from '../src/backend/Announcements.ts'
import { agentTools } from '../src/backend/appTools/followUp.ts'
import { layer as appTools } from '../src/backend/appTools/layer.ts'
import { Continuations } from '../src/backend/Continuations.ts'
import { careHandlers } from '../src/backend/care/handlers.ts'
import { Exec } from '../src/backend/Exec.ts'
import { Examples } from '../src/backend/examples/Examples.ts'
import { FollowUps } from '../src/backend/FollowUps.ts'
import { type Env, FolderEnv, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Lookouts } from '../src/backend/Lookouts.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { Schedules } from '../src/backend/Schedules.ts'
import { SetAsides } from '../src/backend/SetAsides.ts'
import { Shortening } from '../src/backend/Shortening.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads, UndoPatience } from '../src/backend/Threads.ts'
import { Watch } from '../src/backend/Watch.ts'
import { Ports } from '../src/backend/worktrees/Ports.ts'
import { makeSetUp } from '../src/backend/worktrees/setUp.ts'
import { isActive, type ThreadId } from '../src/shared/domain.ts'
import type { ToMain } from '../src/shared/host.ts'
import type { Care } from '../src/shared/rpc/care.ts'
import { pretending } from './agents.ts'
import { FakeGh } from './fakeGh.ts'

/** The app's backend with some agents, on a repo with a branch `basket`. */
export const setupWith = Effect.fnUntraced(function* (agents: typeof pretending, hasTools = false) {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'care-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const folder = join(dir, 'shop')
  mkdirSync(folder)
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' })
  git('init', '-qb', 'basket')
  git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x')
  const gitHub = new FakeGh(join(dir, 'bin'))
  /** The branch in the folder each time its environment was asked for. */
  const choosing: Array<string> = []

  const launch = Effect.gen(function* () {
    const scope = yield* Scope.make()
    const said: Array<ToMain> = []
    const main = { postMessage: (message: ToMain) => said.push(message), on: () => {}, off: () => {} }
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        Announcements.layer(main).pipe(
          Layer.provide(FollowUps.layer),
          Layer.provide(Continuations),
          Layer.provide(Shortening),
          Layer.provideMerge(Schedules.layer),
          Layer.provideMerge(
            hasTools ? agentTools.pipe(Layer.provide([FollowUps.layer, Lookouts.layer, SetAsides.layer])) : Layer.empty,
          ),
          Layer.provideMerge(Examples.layer),
          Layer.provideMerge(Threads.layer),
          Layer.provideMerge(hasTools ? appTools() : Layer.empty),
          // Without the copy only what the agent says tells what changed, and the pretend one doesn't say what it writes.
          Layer.provide(Layer.succeed(UndoPatience, '1 day')),
          Layer.provideMerge(Preferences.layer),
          Layer.provideMerge(agents(dir)),
          Layer.provideMerge(Exec.layer),
          Layer.provideMerge(Watch.layer),
          Layer.provideMerge(
            Layer.succeed(
              LoginEnv,
              Effect.succeed({ ...process.env, PATH: gitHub.path, SHELL: '/bin/sh' } as unknown as Env),
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(FolderEnv, (cwd) =>
              Effect.sync(() => {
                choosing.push(spawnSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).stdout.trim())
                return { PORT: '1', NODE_FOR: cwd }
              }),
            ),
          ),
          Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
        ),
      ),
      scope,
    )
    const threads = Context.get(context, Threads)
    const store = Context.get(context, Store)
    const ports = Context.get(context, Ports)
    const preferences = Context.get(context, Preferences)
    const schedules = Context.get(context, Schedules)
    const care = yield* makeSetUp(join(dir, 'packages')).pipe(
      Effect.flatMap(careHandlers),
      Effect.provide(context),
      Scope.provide(scope),
    )
    const { id: projectId } = yield* threads.addProject(folder)
    const itemsOf = (id: ThreadId) =>
      threads.watch(id).pipe(
        Stream.runHead,
        Effect.map((first) => {
          const snapshot = Option.getOrThrow(first)
          return snapshot._tag === 'Snapshot' ? snapshot.items : []
        }),
      )
    /** Checks, notices and the app's own messages, in short. */
    const story = (id: ThreadId) =>
      Effect.map(itemsOf(id), (all) =>
        all.flatMap(({ content, status }) => {
          if (content._tag === 'Check') return [`check ${status}`]
          if (content._tag === 'Notice') return [content.text]
          return content._tag === 'UserMessage' ? [content.by ?? 'user'] : []
        }),
      )
    const until = <A, E>(read: Effect.Effect<A, E>, is: (value: A) => boolean) =>
      read.pipe(
        Effect.tap((value) => (is(value) ? Effect.void : Effect.promise(() => setTimeout(30)))),
        Effect.repeat({ until: is }),
      )
    const state = Effect.map(Stream.runHead(care.WatchCare()), (first): Care => Option.getOrThrow(first))
    const lastly = (id: ThreadId, text: string) => until(story(id), (all) => all.at(-1)?.includes(text) === true)
    const isQuiet = Effect.gen(function* () {
      if (Option.getOrThrow(yield* Stream.runHead(threads.isUnderway))) return false
      const { threads: chats } = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      return !chats.some(({ state }) => isActive(state) && state._tag !== 'AwaitingApproval')
    })
    /**
     * Once an agent and whatever follows its turn are over, so that what isn't there won't come. Quiet for a while, as
     * one thing leads to the next. Never ends while a check hangs.
     */
    const settled = Effect.gen(function* () {
      for (let quiet = 0; quiet < 10; ) {
        yield* Effect.promise(() => setTimeout(50))
        quiet = (yield* isQuiet) ? quiet + 1 : 0
      }
    })
    /** What macOS was asked to show. */
    const told = () => said.flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
    /** Each time that changed: whether a chat is at work, for a quit and on battery. */
    const works = () =>
      said
        .flatMap((it) => (it._tag === 'BusyChats' ? [it.onBattery && it.chats.some(({ hasTurn }) => hasTurn)] : []))
        .filter((it, at, all) => it !== all[at - 1])
    /** Whether the last notification is gone again. */
    const isWithdrawnLast = () => said.findLast(({ _tag }) => _tag !== 'BusyChats')?._tag === 'Withdraw'
    return {
      ...{
        context,
        threads,
        care,
        ports,
        preferences,
        schedules,
        store,
        projectId,
        itemsOf,
        story,
        until,
        state,
        lastly,
        settled,
        told,
        works,
        isWithdrawnLast,
      },
      newThread: Effect.map(threads.createThread(projectId), ({ id }) => id),
      idle: (id: ThreadId) => until(threads.findThread(id), (thread) => thread.state._tag === 'Idle'),
      quit: Scope.close(scope, Exit.void),
    }
  })
  return { choosing, folder, git, gitHub, launch }
})
export const setup = setupWith(pretending)

/** A check that takes as long as the test needs, however busy the Mac is. Not for ever, when the tests were stopped. */
export const waitFor = (file: string) => `until [ -e '${file}' ] || [ ! -e '${dirname(file)}' ]; do sleep 0.1; done`
