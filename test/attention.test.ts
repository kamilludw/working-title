import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import {
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Schedule,
  Scope,
  Stream,
  SubscriptionRef,
} from 'effect'
import { TestClock } from 'effect/testing'
import { afterEach, beforeEach, vi } from 'vitest'
import * as Announcements from '../src/backend/Announcements.ts'
import { Exec } from '../src/backend/Exec.ts'
import { FollowUps } from '../src/backend/FollowUps.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { chargeIn, makeAwake } from '../src/main/awake.ts'
import {
  ApprovalId,
  askedAt,
  type FileChange,
  type Item,
  ItemId,
  ProjectId,
  QueuedId,
  type Retry,
  SCRATCH,
  type Thread,
  ThreadId,
  type Workspace,
} from '../src/shared/domain.ts'
import type { FollowUp } from '../src/shared/followUp.ts'
import { type Answer, fullTitle, PAGE_GONE, type ToMain } from '../src/shared/host.ts'
import { waitsOf } from '../src/shared/limits.ts'
import { momentOf } from '../src/shared/obstacleText.ts'
import { DEFAULT_PREFERENCES } from '../src/shared/preferences.ts'
import { placesOf, snippetOf, wordsIn } from '../src/shared/search.ts'
import { pretending } from './agents.ts'
import { soon } from './soon.ts'

const NONE: Thread['queue'] = []
const NOTHING: Thread['background'] = []

const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'attention-'))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const launch = Effect.gen(function* () {
    const said: Array<ToMain> = []
    const listeners = new Set<(event: { readonly data: unknown }) => void>()
    const main: Announcements.MainPort = {
      postMessage: (message) => said.push(message),
      on: (_, listener) => listeners.add(listener),
      off: (_, listener) => listeners.delete(listener),
    }
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(
      Layer.fresh(
        Announcements.layer(main).pipe(
          Layer.provide(FollowUps.layer),
          Layer.provideMerge(Threads.layer),
          Layer.provideMerge(Preferences.layer),
          Layer.provide(pretending(dir)),
          Layer.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
          Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
        ),
      ),
      scope,
    )
    const threads = Context.get(context, Threads)
    const until = (is: () => boolean) =>
      Effect.sync(is).pipe(
        Effect.flatMap((done) => (done ? Effect.void : Effect.fail('not yet' as const))),
        Effect.eventually,
        soon,
      )
    const threadOf = (id: ThreadId) =>
      Stream.runHead(threads.workspace).pipe(
        Effect.map((all) => Option.getOrThrow(all).threads.find((thread) => thread.id === id)),
      )
    return {
      threads,
      preferences: Context.get(context, Preferences),
      store: Context.get(context, Store),
      /** Without the lists of busy chats. */
      news: () => said.filter(({ _tag }) => _tag !== 'BusyChats'),
      busy: () => said.findLast(({ _tag }) => _tag === 'BusyChats'),
      answer: (answer: Answer) => {
        for (const listener of listeners) listener({ data: answer })
      },
      pageGone: () => {
        for (const listener of listeners) listener({ data: PAGE_GONE })
      },
      until,
      threadOf,
      idle: (id: ThreadId) =>
        threads.workspace.pipe(
          Stream.takeUntil(({ threads }) => threads.find((thread) => thread.id === id)?.state._tag === 'Idle'),
          Stream.runDrain,
        ),
      newThread: Effect.gen(function* () {
        const { id } = yield* threads.addProject(dir)
        return (yield* threads.createThread(id)).id
      }),
      quit: Scope.close(scope, Exit.void),
    }
  })
  return { dir, launch }
})

describe('what the user hears about', () => {
  it.live('is a question of an agent that goes on meanwhile, once', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      yield* first.threads.look([], true)
      yield* first.threads.sendTurn(id, 'ask aside')
      yield* first.until(() => first.news().length > 0)
      const [told] = first.news()
      assert.deepInclude(told, { _tag: 'Notify', threadId: id, body: 'Which database?\nWhich parts first?' })
      const state = (yield* first.threadOf(id))?.state
      assert.isTrue(state?._tag === 'Running' && state.asks !== undefined)
      // It works, so the Mac stays awake for it.
      yield* first.until(() => {
        const busy = first.busy()
        return busy?._tag === 'BusyChats' && busy.working && busy.chats.some(({ needsYou }) => needsYou)
      })

      yield* first.threads.queueMessage(id, { text: 'SQLite', images: [] }, 'now')
      yield* first.until(() => first.news().some(({ _tag }) => _tag === 'Withdraw'))
      yield* first.idle(id)
      const after = yield* first.threads.watch(id).pipe(Stream.runHead)
      const items = Option.isSome(after) && after.value._tag === 'Snapshot' ? after.value.items : []
      // It got the answer in the same turn.
      assert.deepInclude(
        items.map(({ content }) => content._tag === 'UserMessage' && [content.text, content.during]),
        ['SQLite', true],
      )
      assert.strictEqual(first.news().filter((it) => it._tag === 'Notify' && it.body.startsWith('Which')).length, 1)
      yield* first.quit
      void dir
    }),
  )

  it.live('is that such an agent finished, once, while its question goes on needing them', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      const waitingIn = ({ busy, until }: typeof first, count: number) =>
        until(() => {
          const last = busy()
          return last?._tag === 'BusyChats' && last.chats.filter(({ needsYou }) => needsYou).length === count
        })
      yield* first.preferences.set({ notifications: { finished: true, needsYou: false, sound: false } })
      yield* first.threads.look([], true)
      yield* first.threads.sendTurn(id, 'ask aside one')
      yield* first.idle(id)
      yield* first.until(() => first.news().length > 0)
      yield* waitingIn(first, 1)
      const bodies = first.news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      assert.deepStrictEqual(bodies, ['Answer when you like.'])
      // Reading it answers nothing.
      yield* first.threads.look([id], true)
      yield* first.until(() => first.news().at(-1)?._tag === 'Withdraw')
      const asks = askedAt((yield* first.threadOf(id))?.state ?? { _tag: 'Idle' })
      assert.isNumber(asks)
      yield* first.quit

      const next = yield* launch
      assert.deepStrictEqual((yield* next.threadOf(id))?.state, { _tag: 'Idle', asks: asks ?? 0 })
      yield* waitingIn(next, 1)
      yield* next.threads.archive(id, true)
      yield* waitingIn(next, 0)
      yield* next.quit
      const last = yield* launch
      assert.deepStrictEqual((yield* last.threadOf(id))?.state, { _tag: 'Idle' })
      yield* last.threads.archive(id, false)
      yield* waitingIn(last, 1)
      const copy = yield* last.threads.watch(id).pipe(Stream.runHead)
      const [message] = Option.isSome(copy) && copy.value._tag === 'Snapshot' ? copy.value.items : []
      if (message) assert.deepStrictEqual((yield* last.threads.forkThread(id, message.id)).state, { _tag: 'Idle' })
      yield* last.threads.sendTurn(id, 'SQLite')
      yield* last.idle(id)
      yield* waitingIn(last, 0)
      assert.deepStrictEqual((yield* last.threadOf(id))?.state, { _tag: 'Idle' })
      yield* last.quit
      void dir
    }),
  )

  it.live('is each such question once, whatever comes in between', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      yield* first.threads.look([], true)
      yield* first.threads.sendTurn(id, 'ask aside twice')
      const bodies = () => first.news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      yield* first.until(() => bodies().some((body) => body.startsWith('Run this')))
      const state = (yield* first.threadOf(id))?.state
      assert.isTrue(state?._tag === 'AwaitingApproval')
      if (state?._tag === 'AwaitingApproval') yield* first.threads.respond(id, state.approvalId, 'accept')
      yield* first.until(() => bodies().some((body) => body.endsWith('Which parts first?')))
      assert.deepStrictEqual(bodies(), [
        'Which database?',
        'Run this command?\nmake test',
        'Which database?\nWhich parts first?',
      ])
      yield* first.quit
    }),
  )

  it.live('is a chat that finished out of sight, until it is opened', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      yield* first.threads.look([id], true)
      yield* first.threads.sendTurn(id, 'seen')
      yield* first.idle(id)
      assert.isNull((yield* first.threadOf(id))?.unread)

      yield* first.threads.look([], true)
      yield* first.threads.sendTurn(id, 'unseen')
      yield* first.until(() => first.news().length > 0)
      assert.deepStrictEqual(first.news(), [
        {
          _tag: 'Notify',
          threadId: id,
          title: `${basename(dir)} · seen`,
          body: 'Echo: unseen',
          sound: null,
          approvalId: null,
          canReply: true,
        },
      ])
      assert.isNumber((yield* first.threadOf(id))?.unread)
      yield* first.quit

      const next = yield* launch
      assert.isNumber((yield* next.threadOf(id))?.unread)
      yield* next.threads.look([id], true)
      yield* next.until(() => next.news().length > 0)
      // Nothing about what was unread already.
      assert.deepStrictEqual(next.news(), [{ _tag: 'Withdraw', threadId: id }])
      assert.isNull((yield* next.threadOf(id))?.unread)
    }),
  )

  it.live('is the open chat too, once nobody has been at the Mac since it ended', () =>
    Effect.gen(function* () {
      const { idle, news, newThread, threadOf, threads, until } = yield* (yield* setup).launch
      const [id, stopped] = [yield* newThread, yield* newThread]
      const bodies = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      const leave = (leftAt: number) => threads.look([], false, false, leftAt)
      yield* threads.look([id], true)
      yield* threads.sendTurn(id, 'seen')
      yield* idle(id)
      yield* Effect.sleep('5 millis')
      yield* leave(Date.now())
      assert.isNull((yield* threadOf(id))?.unread)

      yield* threads.look([id], false)
      const touched = Date.now()
      yield* threads.sendTurn(id, 'missed')
      yield* idle(id)
      assert.isNull((yield* threadOf(id))?.unread)
      yield* leave(touched)
      yield* until(() => bodies().length > 0)
      // Later news comes at once.
      yield* threads.sendTurn(id, 'more')
      yield* until(() => bodies().length > 1)
      assert.deepStrictEqual(bodies(), ['Echo: missed', 'Echo: more'])
      assert.isNumber((yield* threadOf(id))?.unread)
      yield* threads.look([id], false)
      yield* until(() => news().at(-1)?._tag === 'Withdraw')
      assert.isNull((yield* threadOf(id))?.unread)

      yield* threads.look([stopped], true)
      yield* threads.sendTurn(stopped, 'wait')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ state }) => state._tag === 'Running')),
        Stream.runDrain,
      )
      yield* threads.interrupt(stopped)
      yield* idle(stopped)
      yield* leave(touched)
      yield* Effect.sleep('100 millis')
      assert.lengthOf(bodies(), 2)
      assert.isNull((yield* threadOf(stopped))?.unread)
    }),
  )

  it.live('is a question that nobody was there for, also on the overview, but each only once', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const asked = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.threadId] : []))
      const waiting = (count: number) =>
        threads.workspace.pipe(
          Stream.takeUntil(
            (all) => all.threads.filter(({ state }) => state._tag === 'AwaitingApproval').length === count,
          ),
          Stream.runDrain,
        )
      const [early, open, other, third] = [yield* newThread, yield* newThread, yield* newThread, yield* newThread]
      yield* threads.look([], true, true)
      yield* threads.sendTurn(early, 'approve this')
      yield* waiting(1)
      yield* Effect.sleep('100 millis')
      const touched = Date.now()
      yield* threads.look([open], true)
      yield* threads.sendTurn(open, 'approve that')
      yield* waiting(2)
      yield* threads.sendTurn(other, 'approve another')
      yield* until(() => asked().length > 0)
      assert.deepStrictEqual(asked(), [other])
      yield* threads.look([], false, false, touched)
      yield* until(() => asked().length > 1)
      yield* threads.sendTurn(third, 'approve more')
      yield* until(() => asked().length > 2)
      yield* threads.look([open], false)
      yield* Effect.sleep('100 millis')
      assert.deepStrictEqual(asked(), [other, open, third])
      // A question stays until it is answered.
      assert.isFalse(news().some(({ _tag }) => _tag === 'Withdraw'))

      for (const id of [open, other, third]) yield* threads.deleteThread(id)
      yield* threads.look([], true, true)
      yield* threads.deleteThread(early)
      const alone = yield* newThread
      const again = Date.now()
      yield* threads.sendTurn(alone, 'approve this')
      yield* waiting(1)
      yield* Effect.sleep('100 millis')
      assert.lengthOf(asked(), 3)
      yield* threads.look([], false, false, again)
      yield* until(() => asked().at(-1) === alone)
    }),
  )

  it.live('is a chat that a crash cut off, but not one that the user quit', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const [crashed, stopped] = [yield* first.newThread, yield* first.newThread]
      yield* first.threads.sendTurn(stopped, 'wait')
      yield* first.until(() => JSON.stringify(first.busy() ?? null).includes(stopped))
      yield* first.quit
      const next = yield* launch
      assert.isNumber((yield* next.threadOf(stopped))?.unread)
      assert.deepStrictEqual(next.news(), [])
      yield* next.quit
      // As a crash would leave it.
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.prepare("UPDATE settings SET value = ? WHERE key = 'working'").run(JSON.stringify([crashed]))
      db.close()
      const last = yield* launch
      yield* last.until(() => last.news().length > 0)
      const [news] = last.news()
      assert.deepInclude(news, { threadId: crashed, body: 'The app stopped while the agent was working.' })
    }),
  )

  it.live('is not a chat that they marked as unread, which stays so until they went elsewhere', () =>
    Effect.gen(function* () {
      const { newThread, news, threadOf, threads, until } = yield* (yield* setup).launch
      const [id, other] = [yield* newThread, yield* newThread]
      const unread = (id: ThreadId) => Effect.map(threadOf(id), (thread) => thread?.unread ?? null)
      yield* threads.look([id], true)
      yield* threads.setUnread(id)
      yield* threads.setUnread(other)
      // To another app, and back.
      yield* threads.look([], false)
      yield* threads.look([id], false)
      assert.isNumber(yield* unread(id))
      yield* threads.look([other], true)
      assert.isNumber(yield* unread(id))
      assert.isNull(yield* unread(other))
      yield* threads.look([id], true)
      assert.isNull(yield* unread(id))
      // What happens after that is news again.
      yield* threads.setUnread(id)
      yield* threads.sendTurn(id, 'more')
      yield* threads.look([], false)
      yield* until(() => news().some(({ _tag }) => _tag === 'Notify'))
      assert.deepStrictEqual(
        news().flatMap((it) => (it._tag === 'Notify' ? [[it.threadId, it.body]] : [])),
        [[id, 'Echo: more']],
      )
      yield* threads.archive(other, true)
      yield* threads.setUnread(other)
      assert.isNull(yield* unread(other))
    }),
  )

  it.live('is not a chat that the app marks as unread, which is read once they are back at it', () =>
    Effect.gen(function* () {
      const { idle, newThread, news, threadOf, threads, until } = yield* (yield* setup).launch
      const [id, other] = [yield* newThread, yield* newThread]
      yield* threads.look([id], true)
      yield* threads.look([], false)
      yield* threads.setUnread(id, false)
      assert.isNumber((yield* threadOf(id))?.unread)
      yield* threads.sendTurn(other, 'more')
      yield* idle(other)
      yield* until(() => news().some((it) => it._tag === 'Notify' && it.threadId === other))
      assert.isFalse(news().some((it) => it._tag === 'Notify' && it.threadId === id))
      yield* threads.look([id], false)
      assert.isNull((yield* threadOf(id))?.unread)
    }),
  )

  it.live('leaves the chat they marked as unread so when the app starts with it open', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      yield* first.threads.look([id], true)
      yield* first.threads.setUnread(id)
      yield* first.quit
      const next = yield* launch
      yield* next.threads.look([id], false)
      assert.isNumber((yield* next.threadOf(id))?.unread)
      yield* next.threads.look([], true)
      yield* next.quit
      const last = yield* launch
      yield* last.threads.look([id], false)
      assert.isNull((yield* last.threadOf(id))?.unread)
    }),
  )

  it.live('is nothing while two chats are compared', () =>
    Effect.gen(function* () {
      const first = yield* (yield* setup).launch
      const [one, other] = [yield* first.newThread, yield* first.newThread]
      yield* first.threads.look([one, other], true)
      for (const id of [one, other]) {
        yield* first.threads.sendTurn(id, 'seen')
        yield* first.idle(id)
        assert.isNull((yield* first.threadOf(id))?.unread)
      }
      assert.deepStrictEqual(first.news(), [])
    }),
  )

  it.live('is a question, which the notification can answer', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { answer, busy, news, newThread, threads, until } = yield* launch
      const threadId = yield* newThread
      yield* threads.sendTurn(threadId, 'approve this')
      yield* until(() => news().length > 0)
      const [asked] = news()
      assert.deepInclude(asked, {
        title: `${basename(dir)} · approve this`,
        body: 'Run this command?\nmake test\nNeeds network access',
      })
      assert.deepStrictEqual(busy(), {
        _tag: 'BusyChats',
        chats: [
          { threadId, title: 'approve this', project: basename(dir), needsYou: true, hasTurn: true, works: false },
        ],
        working: false,
        onBattery: false,
        goesOnAt: null,
      })
      if (asked?._tag !== 'Notify' || asked.approvalId === null) return assert.fail('no answers')
      answer({ _tag: 'Answer', threadId, approvalId: asked.approvalId, decision: 'decline' })
      yield* until(() => news().length === 3)
      assert.deepStrictEqual(news()[1], { _tag: 'Withdraw', threadId })
      assert.deepInclude(news()[2], { body: 'You chose decline' })
      assert.deepStrictEqual(busy(), { _tag: 'BusyChats', chats: [], working: false, onBattery: false, goesOnAt: null })
      // Too late.
      answer({ _tag: 'Answer', threadId, approvalId: asked.approvalId, decision: 'accept' })
      yield* threads.deleteThread(threadId)
      yield* until(() => news().length === 4)
      assert.deepStrictEqual(news()[3], { _tag: 'Withdraw', threadId })
    }),
  )

  it.live('is the end of a chat, which takes a reply, also while it works again', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { answer, idle, news, newThread, threadOf, threads, until } = yield* launch
      const id = yield* newThread
      const isBusy = threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ state }) => state._tag === 'Running')),
        Stream.runDrain,
      )
      const reply = (text: string) => answer({ _tag: 'Reply', threadId: id, text })
      const bodies = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      const texts = Effect.map(Stream.runHead(threads.watch(id)), (first) =>
        Option.isSome(first) && first.value._tag === 'Snapshot'
          ? first.value.items.flatMap(({ content }) => ('text' in content ? [content.text] : []))
          : [],
      )
      yield* threads.sendTurn(id, 'hello')
      yield* until(() => bodies().length === 1)
      reply('yes')
      yield* until(() => bodies().length === 2)
      assert.deepStrictEqual(bodies(), ['Echo: hello', 'Echo: yes'])
      assert.deepStrictEqual(yield* texts, ['hello', 'Echo: hello', 'yes', 'Echo: yes'])

      yield* threads.sendTurn(id, 'wait')
      yield* isBusy
      reply('and this')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ queue }) => queue[0]?.text === 'and this')),
        Stream.runDrain,
      )
      yield* threads.interrupt(id)
      yield* idle(id)

      const worktree = { path: join(dir, 'gone'), base: null }
      const { projectId } = (yield* threadOf(id)) ?? assert.fail('no chat')
      const lost = yield* threads.createThread(projectId, { worktree })
      answer({ _tag: 'Reply', threadId: lost.id, text: 'yes, and delete the branch' })
      yield* until(() => bodies().some((body) => body.startsWith('Your reply')))
      assert.deepInclude(news().at(-1), {
        threadId: lost.id,
        body: `Your reply could not be sent. This chat’s folder is gone: ${worktree.path}\n\nyes, and delete the branch`,
        approvalId: null,
      })
      assert.notProperty(news().at(-1), 'canReply')
    }),
  )

  it.live(
    'is a question at the end of a turn, also for who only hears of questions, without the line for the app',
    () =>
      Effect.gen(function* () {
        const { launch } = yield* setup
        const { news, newThread, preferences, threads, until } = yield* launch
        yield* preferences.set({ notifications: { finished: false, needsYou: true, sound: false } })
        const [asks, ends] = [yield* newThread, yield* newThread]
        yield* threads.sendTurn(ends, 'hello')
        yield* threads.sendTurn(asks, 'say All green.\n\nShall I open the PR?\n\n<replies>Yes | No</replies>')
        yield* until(() => news().length > 0)
        assert.deepInclude(news()[0], { threadId: asks, body: 'Shall I open the PR?', canReply: true })
        yield* Effect.sleep('100 millis')
        assert.strictEqual(news().length, 1)
      }),
  )

  it.live('is an open question, also when a turn or a notice follows it', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { idle, news, newThread, preferences, threads, until } = yield* launch
      yield* preferences.set({ notifications: { finished: false, needsYou: true, sound: false } })
      const bodies = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      const id = yield* newThread
      yield* threads.sendTurn(id, 'say Shall I open the PR?\n<replies>Yes | No</replies>')
      yield* until(() => bodies().length > 0)
      for (const [at, send] of [
        threads.tell(id, 'It was merged.'),
        threads.sendTurn(id, 'hello', [], 'followUp'),
      ].entries()) {
        yield* send
        // What it said before is withdrawn.
        yield* until(() => bodies().length > at + 1)
        assert.strictEqual(bodies().at(-1), 'Shall I open the PR?')
        yield* idle(id)
      }
      yield* threads.sendTurn(id, 'hello')
      yield* idle(id)
      yield* Effect.sleep('300 millis')
      assert.lengthOf(bodies(), 3)
    }),
  )

  it.live('is each of two that come in the same millisecond', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { news, newThread, threads, until } = yield* launch
      const bodies = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
      const id = yield* newThread
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
      yield* threads.sendTurn(id, 'say Done.')
      yield* until(() => bodies().length === 1)
      yield* threads.tell(id, 'It was merged.')
      yield* until(() => bodies().length === 2)
    }),
  )

  it('can allow a message to others only when all that the call says is in sight', () => {
    const about = 'to: a@x.y\nbcc: b@x.y'
    const told = (text: string) =>
      Announcements.notification(
        {
          id: ThreadId.make('t'),
          title: 't',
          state: { _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') },
        } as Thread,
        null,
        {
          items: [],
          approvals: [
            {
              _tag: 'Action',
              id: ApprovalId.make('a'),
              title: 'Send this message?',
              detail: `${about}\n\n${text}`,
              message: { about, text },
              reason: null,
              options: ['accept', 'decline'],
            },
          ],
        },
        false,
      )
    assert.deepInclude(told('Hello'), {
      body: `Send this message?\n${about}\nHello`,
      approvalId: ApprovalId.make('a'),
    })
    assert.isNull(told('Hello. '.repeat(100)).approvalId)
  })

  it('knocks when it waits for you, and clicks when it is done', () => {
    const item = (content: Item['content'], status: Item['status'] = 'completed'): Item => ({
      id: ItemId.make('i'),
      status,
      content,
    })
    const soundOf = (state: Thread['state'], items: ReadonlyArray<Item>, isOn = true) => {
      const thread = { id: ThreadId.make('t'), title: 't', provider: 'claude', state } as Thread
      return Announcements.notification(thread, null, { items, approvals: [] }, isOn).sound
    }
    const said = (text: string) => item({ _tag: 'AgentMessage', text })
    const told = (text: string, waits: boolean) =>
      item({ _tag: 'Notice', text, news: true, ...(waits && { waits: true }) })
    const idle = { _tag: 'Idle' } as const
    const check = item({ _tag: 'Check', command: 'pnpm test', output: '' }, 'failed')
    const asks = [{ id: 'q', text: 'Which', options: [], many: false, open: true, secret: false }]
    const waiting: ReadonlyArray<readonly [Thread['state'], ...ReadonlyArray<Item>]> = [
      [{ _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') }],
      [idle, said('It is ready.\n\nShall I push? It takes a minute.')],
      [idle, said(`Shall I push? ${'It takes a while. '.repeat(20)}`)],
      [idle, said('Shall I run `a?.b` with this?\n```sh\npnpm build\n```')],
      [idle, item({ _tag: 'AgentMessage', text: 'Which', asks })],
      [idle, item({ _tag: 'AgentMessage', text: 'Where to?\n\n- A: a branch\n- B: the PR', replies: ['A', 'B'] })],
      [idle, item({ _tag: 'Proposal', text: 'First this.' })],
      [{ _tag: 'Failed', reason: 'It broke.' }, said('Done.')],
      [idle, said('All pass.'), check],
      [idle, told('Failed: pnpm build', true)],
      [idle, item({ _tag: 'Notice', text: 'It has news.', news: true, newsOf: 3 })],
      [idle, item({ _tag: 'Notice', text: 'The app quit.', news: true, obstacle: { _tag: 'CutOff' } })],
    ]
    for (const [state, ...items] of waiting) {
      assert.strictEqual(soundOf(state, items), 'knock', JSON.stringify([state, items.at(-1)]))
      assert.isNull(soundOf(state, items, false))
    }
    for (const last of [
      said('All 212 tests pass.'),
      said('Why did it fail? A race.\n\nIt is mended.'),
      said('See https://x.y/?a=b for more.'),
      said('All pass. It now reads `a?.b ?? c`.'),
      said('It now reads:\n\n```ts\nconst a = b\n\nconst c = a ? b : d\n```'),
      told('Pull request #3: all checks passed.', false),
    ]) {
      assert.strictEqual(soundOf(idle, [last]), 'click', JSON.stringify(last))
      assert.isNull(soundOf(idle, [last], false))
    }
  })

  it('takes a reply only when it shows the agent’s own last words', () => {
    const item = (content: Item['content'], status: Item['status'] = 'completed'): Item => ({
      id: ItemId.make('i'),
      status,
      content,
    })
    const canReply = (state: Thread['state'], ...items: ReadonlyArray<Item>) =>
      'canReply' in
      Announcements.notification(
        { id: ThreadId.make('t'), title: 't', state } as Thread,
        null,
        { items, approvals: [] },
        false,
      )
    const idle = { _tag: 'Idle' } as const
    const said = item({ _tag: 'AgentMessage', text: 'All pass. Shall I merge?' })
    assert.isTrue(canReply(idle, said))
    const asks = [{ id: 'q', text: 'Which?', options: [], many: false, open: true, secret: false }]
    const limit = { _tag: 'Limit', limit: null, resetsAt: null } as const
    for (const [state, ...items] of [
      [{ _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') }, said],
      [{ _tag: 'Failed', reason: 'It broke.' }, said],
      [{ _tag: 'Failed', reason: 'It broke.' }, said, item({ _tag: 'Notice', text: 'It broke.' }, 'failed')],
      [{ _tag: 'Failed', reason: 'Limit', obstacle: limit }, said],
      [idle, said, item({ _tag: 'Proposal', text: 'First this.' })],
      [idle, said, item({ _tag: 'Check', command: 'pnpm test', output: '' }, 'failed')],
      [idle, said, item({ _tag: 'Notice', text: 'It was merged.', news: true })],
      [idle, item({ _tag: 'AgentMessage', text: 'Which?', asks })],
      [idle],
    ] as ReadonlyArray<readonly [Thread['state'], ...ReadonlyArray<Item>]>)
      assert.isFalse(canReply(state, ...items), JSON.stringify([state, items.at(-1)]))
  })

  it.live('is a plan limit once for each account and reset, until somebody works on it again', () =>
    Effect.gen(function* () {
      const { news, newThread, threadOf, threads, until } = yield* (yield* setup).launch
      const { accounts } = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
      const codex = accounts.find(({ provider }) => provider === 'codex')?.id ?? assert.fail('no Codex')
      const told = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.threadId] : []))
      const [noon, later] = ['2100-01-01T12:00:00', '2100-01-02T12:00:00']
      /** Runs into it, once the chat is what it is about. */
      const reach = Effect.fnUntraced(function* (id: ThreadId, at: string) {
        const before = told().length
        yield* threads.sendTurn(id, `limit ${at}`)
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.find((thread) => thread.id === id)?.state._tag === 'Failed'),
          Stream.runDrain,
        )
        assert.isNumber((yield* threadOf(id))?.unread)
        yield* Effect.sleep('100 millis')
        return told().length - before
      })
      const working = [yield* newThread, yield* newThread, yield* newThread]
      const [one, two, three] = working as [ThreadId, ThreadId, ThreadId]
      // They were all at work when the first ran into it.
      for (const id of [two, three]) yield* threads.sendTurn(id, 'wait')
      for (const id of [two, three])
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.find((thread) => thread.id === id)?.state._tag === 'Running'),
          Stream.runDrain,
        )
      assert.strictEqual(yield* reach(one, noon), 1)
      assert.deepInclude(news().at(-1), {
        threadId: one,
        body: `Plan limit reached (5 hours). Resets ${momentOf(Date.parse(noon))}.`,
      })
      // Told a little apart, as Claude does.
      for (const [id, at] of [
        [two, '2100-01-01T12:00:00.4'],
        [three, '2100-01-01T11:59:59.8'],
      ] as const) {
        yield* threads.queueMessage(id, { text: `limit ${at}`, images: [] }, 'afterTurn')
        yield* threads.queueMessage(id, { text: 'go on', images: [] }, 'now')
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.find((thread) => thread.id === id)?.state._tag === 'Failed'),
          Stream.runDrain,
        )
        assert.isNumber((yield* threadOf(id))?.unread)
      }
      yield* Effect.sleep('100 millis')
      assert.deepStrictEqual(told(), [one])
      // Something else about such a chat.
      yield* threads.tell(two, 'Its pull request was merged.')
      yield* until(() => told().length === 2)
      assert.deepInclude(news().at(-1), { threadId: two, body: 'Its pull request was merged.' })

      const other = yield* newThread
      const settings = (yield* threads.findThread(other)).settings
      yield* threads.configureThread(other, codex, settings)
      assert.strictEqual(yield* reach(other, noon), 1)
      // Somebody tried again, and there is another limit then.
      assert.strictEqual(yield* reach(two, noon), 1)
      assert.strictEqual(yield* reach(three, later), 1)
      // Nobody knows when.
      yield* threads.sendTurn(one, 'limit')
      yield* until(() => told().at(-1) === one)
      yield* threads.sendTurn(two, 'limit')
      yield* until(() => told().at(-1) === two)
    }),
  )

  it.live('is a known plan limit not again for what the app sends by itself', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const told = () => news().flatMap((it) => (it._tag === 'Notify' ? [it.threadId] : []))
      const [noon, later] = ['2100-01-01T12:00:00', '2100-01-02T12:00:00']
      const reach = Effect.fnUntraced(function* (
        id: ThreadId,
        at: string,
        by?: Parameters<typeof threads.sendTurn>[3],
      ) {
        yield* threads.sendTurn(id, `limit ${at}`, [], by)
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.find((thread) => thread.id === id)?.state._tag === 'Failed'),
          Stream.runDrain,
        )
        yield* Effect.sleep('100 millis')
      })
      const chats = [yield* newThread, yield* newThread, yield* newThread, yield* newThread]
      const [first, followedUp, checked, lookedAfter] = chats as [ThreadId, ThreadId, ThreadId, ThreadId]
      yield* reach(first, noon, 'check')
      yield* reach(followedUp, noon, 'followUp')
      yield* reach(checked, noon, 'check')
      yield* reach(lookedAfter, noon, 'pullRequest')
      assert.deepStrictEqual(told(), [first])
      // The user tries in one of those, and hears of it once more.
      yield* reach(checked, noon)
      assert.deepStrictEqual(told(), [first, checked])
      yield* reach(lookedAfter, noon, 'pullRequest')
      assert.deepStrictEqual(told(), [first, checked])
      // It was to go on after the limit and couldn't, which nobody else tells.
      yield* reach(followedUp, noon, 'limit')
      assert.deepStrictEqual(told(), [first, checked, followedUp])
      yield* reach(lookedAfter, later, 'pullRequest')
      yield* until(() => told().at(-1) === lookedAfter)
    }),
  )

  it.live('is a known plan limit not again each time the agent wakes by itself', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const told = () =>
        news().flatMap((it) => (it._tag === 'Notify' && it.body.startsWith('Plan') ? [it.threadId] : []))
      const [waker, other] = [yield* newThread, yield* newThread]
      const noon = '2100-01-01T12:00:00'
      yield* threads.sendTurn(waker, `wake a.txt limit ${noon}`)
      yield* until(() => news().length === 1)
      yield* threads.sendTurn(other, `limit ${noon}`)
      yield* until(() => told().length === 1)
      for (const _ of [1, 2]) {
        yield* threads.stopTask(waker, 'build')
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.find(({ id }) => id === waker)?.state._tag === 'Failed'),
          Stream.runDrain,
        )
        yield* Effect.sleep('100 millis')
      }
      assert.deepStrictEqual(told(), [other])
      yield* threads.sendTurn(waker, `limit ${noon}`)
      yield* until(() => told().length === 2)
      assert.deepStrictEqual(told(), [other, waker])
    }),
  )

  it.live('is a plan limit again once a turn went well, also for what the app sends by itself', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const told = () =>
        news().flatMap((it) => (it._tag === 'Notify' && it.body.startsWith('Plan') ? [it.threadId] : []))
      const [one, two] = [yield* newThread, yield* newThread]
      const limit = 'limit 2100-01-01T12:00:00'
      yield* threads.sendTurn(one, limit)
      yield* until(() => told().length === 1)
      yield* threads.sendTurn(one, 'hello')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.find(({ id }) => id === one)?.state._tag === 'Idle'),
        Stream.runDrain,
      )
      yield* threads.sendTurn(two, limit, [], 'pullRequest')
      yield* until(() => told().length === 2)
      assert.deepStrictEqual(told(), [one, two])
    }),
  )

  it.live('is a plan limit for the next chat when they looked at the first', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const [seen, missed] = [yield* newThread, yield* newThread]
      yield* threads.sendTurn(missed, 'wait')
      yield* threads.look([seen], true)
      yield* threads.sendTurn(seen, 'limit 2100-01-01T12:00:00')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.find(({ id }) => id === seen)?.state._tag === 'Failed'),
        Stream.runDrain,
      )
      yield* threads.queueMessage(missed, { text: 'limit 2100-01-01T12:00:00', images: [] }, 'afterTurn')
      yield* threads.queueMessage(missed, { text: 'go on', images: [] }, 'now')
      yield* until(() => news().length > 0)
      assert.deepInclude(news()[0], { _tag: 'Notify', threadId: missed })
    }),
  )

  it.live('is no question while they look at the overview, but still that a chat finished', () =>
    Effect.gen(function* () {
      const { news, newThread, threads, until } = yield* (yield* setup).launch
      const [seen, done, missed] = [yield* newThread, yield* newThread, yield* newThread]
      yield* threads.look([], true, true)
      yield* threads.sendTurn(seen, 'approve this')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ state }) => state._tag === 'AwaitingApproval')),
        Stream.runDrain,
      )
      yield* threads.sendTurn(done, 'hello')
      yield* until(() => news().length > 0)
      assert.deepInclude(news()[0], { _tag: 'Notify', threadId: done })
      // Below the first, it may be out of sight.
      const second = yield* newThread
      yield* threads.sendTurn(second, 'approve this too')
      yield* until(() => news().length > 1)
      assert.deepInclude(news()[1], { _tag: 'Notify', threadId: second })
      // Scrolled away from it, or gone to another app.
      yield* threads.look([], false, false)
      yield* threads.sendTurn(missed, 'approve that')
      yield* until(() => news().length > 2)
      assert.deepInclude(news()[2], { _tag: 'Notify', threadId: missed })
    }),
  )

  it.live('is everything once the page is gone, which can’t say that nobody sees it', () =>
    Effect.gen(function* () {
      const { news, newThread, pageGone, threads, until } = yield* (yield* setup).launch
      const [open, other] = [yield* newThread, yield* newThread]
      yield* threads.look([open], true, true)
      pageGone()
      yield* threads.sendTurn(open, 'approve this')
      yield* until(() => news().length > 0)
      assert.deepInclude(news()[0], { _tag: 'Notify', threadId: open })
      yield* threads.sendTurn(other, 'hello')
      yield* until(() => news().length > 1)
    }),
  )

  it.live('is only what they chose, and not a message stopped at once', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const first = yield* launch
      yield* first.preferences.set({ notifications: { finished: false, needsYou: true, sound: true } })
      yield* first.quit
      const { idle, news, newThread, preferences, store, threadOf, threads, until } = yield* launch
      const [stopped, quiet, crashed] = [yield* newThread, yield* newThread, yield* newThread]
      yield* threads.sendTurn(stopped, 'wait')
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ state }) => state._tag === 'Running')),
        Stream.runDrain,
      )
      yield* threads.interrupt(stopped)
      yield* idle(stopped)
      assert.isNull((yield* threadOf(stopped))?.unread)

      yield* threads.sendTurn(quiet, 'hello')
      yield* idle(quiet)
      assert.isNumber((yield* threadOf(quiet))?.unread)
      // Until that has been passed over.
      yield* Effect.sleep('100 millis')
      assert.deepStrictEqual(news(), [])
      yield* preferences.set({ notifications: { finished: true, needsYou: true, sound: true } })
      yield* threads.sendTurn(crashed, 'crash')
      yield* until(() => news().length > 0)
      assert.deepInclude(news()[0], { threadId: crashed, body: 'The fake agent crashed.', sound: 'knock' })

      // From a newer version, or nonsense.
      yield* store.saveSetting('later', '{"a":1}')
      yield* store.saveSetting('notifications', '{"sound":true,"finished":"maybe"}')
      const next = yield* launch
      assert.deepStrictEqual((yield* next.preferences.current).notifications, {
        finished: true,
        needsYou: true,
        sound: false,
      })
      yield* store.saveSetting('notifications', '{"sound":true}')
      // As it was before it could be Always.
      yield* store.saveSetting('limits', '{"goOn":true}')
      const last = yield* launch
      assert.deepStrictEqual((yield* last.preferences.current).notifications, {
        finished: true,
        needsYou: true,
        sound: true,
      })
      assert.strictEqual(waitsOf((yield* last.preferences.current).limits), 'hours')
    }),
  )

  it.live('is no longer a question that ended with the agent, even if they do not hear that it finished', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { preferences, quit } = yield* launch
      yield* preferences.set({ notifications: { finished: false, needsYou: true, sound: false } })
      const threadId = ThreadId.make('t')
      const thread = (state: Thread['state'], unread: number | null) =>
        ({ id: threadId, title: 't', archived: false, queue: NONE, background: NOTHING, state, unread }) as Thread
      const workspace = yield* SubscriptionRef.make<Workspace>({ accounts: [], grants: [], projects: [], threads: [] })
      const show = (only: Thread) => SubscriptionRef.update(workspace, (all) => ({ ...all, threads: [only] }))
      const said: Array<ToMain['_tag']> = []
      const news = () => said.filter((tag) => tag !== 'BusyChats')
      const until = (count: number) =>
        Effect.sync(() => said.length >= count).pipe(
          Effect.repeat({ until: (done) => done, schedule: Schedule.spaced('5 millis') }),
          soon,
        )
      yield* Layer.build(
        Announcements.layer({
          postMessage: ({ _tag }) => said.push(_tag),
          on: () => {},
          off: () => {},
        }).pipe(
          Layer.provide(
            Layer.mock(Threads, {
              cutOff: [],
              unfinished: [],
              workspace: SubscriptionRef.changes(workspace),
              isLookedAt: () => false,
              seesQuestions: () => false,
              isSetUnread: ({ unread }) => unread === 1,
              watch: () => Stream.succeed({ _tag: 'Snapshot', items: [], approvals: [], printed: [] }),
            }),
          ),
          Layer.provide(Layer.mock(FollowUps, { all: Stream.make([]) })),
          Layer.provide(Layer.succeed(Preferences, preferences)),
        ),
      )
      yield* until(1)
      // Also from a chat that they marked as unread, which something it left running woke.
      yield* show(thread({ _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') }, 1))
      yield* until(3)
      yield* show(thread({ _tag: 'Failed', reason: 'gone' }, 2))
      yield* until(5)
      assert.deepStrictEqual(said, ['BusyChats', 'BusyChats', 'Notify', 'BusyChats', 'Withdraw'])

      // Nor that it finished before the question, while it goes on after the answer.
      yield* preferences.set({ notifications: { finished: true, needsYou: true, sound: false } })
      yield* show(thread({ _tag: 'Idle' }, 3))
      yield* until(7)
      yield* show(thread({ _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('b') }, 3))
      yield* until(10)
      yield* show(thread({ _tag: 'Running' }, 3))
      yield* until(12)
      yield* show(thread({ _tag: 'Idle' }, 4))
      yield* until(15)
      const [again, asked, finished] = [
        ['Withdraw', 'Notify'],
        ['Withdraw', 'Notify'],
        ['Withdraw', 'Notify'],
      ]
      assert.deepStrictEqual(news().slice(2), [...again, ...asked, 'Withdraw', ...finished])
      yield* quit
    }),
  )

  it.effect(
    'is a local model that stays away, but not one that is back in a moment, nor a service without a network',
    () =>
      Effect.gen(function* () {
        const running: Thread['state'] = { _tag: 'Running' }
        const offline = (): Thread['state'] => ({ _tag: 'Running', retry: { _tag: 'Offline' } })
        const workspace = yield* SubscriptionRef.make<Workspace>({
          accounts: [],
          grants: [],
          projects: [],
          threads: [],
        })
        const said: Array<ToMain> = []
        const wait = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 30)))
        const show = (provider: Thread['provider'], state: Thread['state']) =>
          Effect.andThen(
            SubscriptionRef.update(workspace, (all) => ({
              ...all,
              threads: [
                {
                  id: ThreadId.make('t'),
                  title: 't',
                  archived: false,
                  queue: NONE,
                  background: NOTHING,
                  unread: null,
                  provider,
                  state,
                } as Thread,
              ],
            })),
            wait,
          )
        let seesQuestions = false
        yield* Layer.build(
          Announcements.layer({ postMessage: (message) => said.push(message), on: () => {}, off: () => {} }).pipe(
            Layer.provide(
              Layer.mock(Threads, {
                cutOff: [],
                unfinished: [],
                workspace: SubscriptionRef.changes(workspace),
                isUnderway: Stream.make(false),
                isBusy: Stream.make(false),
                isLookedAt: () => false,
                seesQuestions: () => seesQuestions,
                isSetUnread: () => false,
                watch: () => Stream.succeed({ _tag: 'Snapshot', items: [], approvals: [], printed: [] }),
              }),
            ),
            Layer.provide(Layer.mock(FollowUps, { all: Stream.make([]) })),
            Layer.provide(Layer.mock(Preferences, { current: Effect.succeed(DEFAULT_PREFERENCES) })),
          ),
        )
        const told = () => said.flatMap((it) => (it._tag === 'Notify' ? [it.body] : []))
        const pass = (time: Duration.Input) => Effect.andThen(TestClock.adjust(time), wait)
        const needsYou = () => {
          const message = said.findLast(({ _tag }) => _tag === 'BusyChats')
          return message?._tag === 'BusyChats' && message.chats[0]?.needsYou
        }
        for (const provider of ['claude', 'codex'] as const) {
          yield* show(provider, offline())
          assert.isFalse(needsYou())
          yield* pass('1 hour')
          yield* show(provider, running)
        }
        yield* show('local', offline())
        assert.isTrue(needsYou())
        yield* pass('20 seconds')
        yield* show('local', running)
        assert.isFalse(needsYou())
        yield* pass('1 minute')
        yield* show('local', offline())
        yield* pass('20 seconds')
        assert.deepStrictEqual(told(), [])
        // It tries again all the time.
        yield* show('local', offline())
        yield* pass('10 seconds')
        assert.lengthOf(told(), 1)
        assert.match(told()[0] ?? '', /^The local model doesn’t answer\. Start Ollama/)
        yield* show('local', running)
        assert.strictEqual(said.findLast(({ _tag }) => _tag !== 'BusyChats')?._tag, 'Withdraw')
        seesQuestions = true
        yield* show('local', offline())
        yield* pass('1 minute')
        assert.lengthOf(told(), 1)
      }),
  )

  describe('while something that Claude left running may wake it', () => {
    const id = ThreadId.make('t')
    const task = { id: 'b', name: 'Run all tests' }
    const item = (content: Item['content'], at: number): Item => ({
      id: ItemId.make(`${at}`),
      status: 'completed',
      content,
      at,
    })
    const started = Effect.gen(function* () {
      const workspace = yield* SubscriptionRef.make<Workspace>({ accounts: [], grants: [], projects: [], threads: [] })
      const said: Array<ToMain> = []
      let items: ReadonlyArray<Item> = []
      let wokenAt: number | null = null
      let isAwaiting = true
      const wait = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 30)))
      const show = (state: Thread['state'], unread: number | null, background: Thread['background']) =>
        Effect.andThen(
          SubscriptionRef.update(workspace, (all) => ({
            ...all,
            threads: [
              { id, title: 't', archived: false, queue: NONE, provider: 'claude', unread, background, state } as Thread,
            ],
          })),
          wait,
        )
      yield* Layer.build(
        Announcements.layer({ postMessage: (message) => said.push(message), on: () => {}, off: () => {} }).pipe(
          Layer.provide(
            Layer.mock(Threads, {
              cutOff: [],
              unfinished: [],
              workspace: SubscriptionRef.changes(workspace),
              isUnderway: Stream.make(false),
              isBusy: Stream.make(false),
              isLookedAt: () => false,
              seesQuestions: () => false,
              isSetUnread: () => false,
              isAwaiting: () => Effect.sync(() => isAwaiting),
              peek: () => Effect.sync(() => ({ items, approvals: [], printed: [], wokenAt })),
              watch: () =>
                Stream.suspend(() => Stream.succeed({ _tag: 'Snapshot', items, approvals: [], printed: [] })),
            }),
          ),
          Layer.provide(Layer.mock(FollowUps, { all: Stream.make([]) })),
          Layer.provide(Layer.mock(Preferences, { current: Effect.succeed(DEFAULT_PREFERENCES) })),
        ),
      )
      yield* wait
      let unread: number | null = null
      return {
        /** A turn with this end, which began with a message or by itself. */
        turn: Effect.fnUntraced(function* (
          text: string,
          {
            left = [task],
            by = 'itself',
            failed = false,
          }: {
            left?: Thread['background']
            by?: 'you' | 'itself' | 'itself, then you'
            failed?: boolean
          } = {},
        ) {
          yield* TestClock.adjust(1000)
          const now = yield* Clock.currentTimeMillis
          wokenAt = by === 'you' ? null : now
          if (by !== 'itself') items = [...items, item({ _tag: 'UserMessage', text: 'Go on' }, now)]
          yield* show({ _tag: 'Running' }, by === 'you' ? null : unread, left)
          items = [...items, item({ _tag: 'AgentMessage', text }, now + 1)]
          unread = now
          yield* show(failed ? { _tag: 'Failed', reason: 'It broke.' } : { _tag: 'Idle' }, unread, left)
        }),
        /** Of the turn that is about to end. */
        check: Effect.suspend(() => show({ _tag: 'Idle', checking: true }, unread, [task])),
        /** The user has seen the chat, whose check goes on. */
        readDuringCheck: show({ _tag: 'Idle', checking: true }, null, [task]),
        /** Nothing else happens but that. */
        leave: (background: Thread['background']) => show({ _tag: 'Idle' }, unread, background),
        serveOnly: () => {
          isAwaiting = false
        },
        pass: (time: Duration.Input) => Effect.andThen(TestClock.adjust(time), wait),
        told: () => said.flatMap((it) => (it._tag === 'Notify' ? [it.body] : [])),
        withdrawn: () => said.some(({ _tag }) => _tag === 'Withdraw'),
      }
    })

    it.effect('is the reply and the end, not each step between', () =>
      Effect.gen(function* () {
        const { check, pass, told, turn, withdrawn } = yield* started
        yield* turn('The tests run.', { by: 'you' })
        assert.deepStrictEqual(told(), ['The tests run.'])
        for (const text of ['Two fail. Running them again.', 'Fixed the other.']) {
          yield* pass('11 minutes')
          yield* check
          yield* turn(text)
        }
        yield* pass('11 minutes')
        assert.isFalse(withdrawn(), 'the first one stays until there is more to tell')
        yield* turn('All 214 pass.', { left: [] })
        assert.deepStrictEqual(told(), ['The tests run.', 'All 214 pass.'])
      }),
    )

    it.effect('is not a step while the project’s check runs, which tells of the end', () =>
      Effect.gen(function* () {
        const { check, pass, serveOnly, told, turn } = yield* started
        yield* turn('Running them again.')
        serveOnly()
        yield* check
        yield* pass('3 hours')
        assert.deepStrictEqual(told(), [])
        yield* turn('All pass.', { left: [] })
        assert.deepStrictEqual(told(), ['All pass.'])
      }),
    )

    it.effect('goes once the chat is read, also while its check runs', () =>
      Effect.gen(function* () {
        const { check, readDuringCheck, turn, withdrawn } = yield* started
        yield* turn('The tests run.', { by: 'you' })
        yield* check
        assert.isFalse(withdrawn())
        yield* readDuringCheck
        assert.isTrue(withdrawn())
      }),
    )

    it.effect('is at once what wants something from the user, failed, or answers them', () =>
      Effect.gen(function* () {
        const { told, turn } = yield* started
        yield* turn('Which one do you want?\n\n1. This\n2. That')
        yield* turn('It got no further.', { failed: true })
        yield* turn('As you like.', { by: 'itself, then you' })
        assert.lengthOf(told(), 3)
      }),
    )

    it.effect('is after a minute that only a server is left', () =>
      Effect.gen(function* () {
        const { pass, serveOnly, told, turn } = yield* started
        serveOnly()
        yield* turn('Done.')
        yield* pass('59 seconds')
        assert.deepStrictEqual(told(), [])
        yield* pass('1 second')
        assert.deepStrictEqual(told(), ['Done.'])
      }),
    )

    it.effect('is after a minute the end of a command that no turn follows', () =>
      Effect.gen(function* () {
        const { leave, pass, serveOnly, told, turn } = yield* started
        yield* turn('Running them again.')
        yield* pass('10 minutes')
        serveOnly()
        yield* leave([])
        assert.deepStrictEqual(told(), [])
        yield* pass('1 minute')
        assert.deepStrictEqual(told(), ['Running them again.'])
      }),
    )

    it.effect('is once after two hours that it still runs, however many steps came between', () =>
      Effect.gen(function* () {
        const { check, pass, told, turn } = yield* started
        yield* turn('It watches.')
        yield* pass('1 hour')
        yield* check
        yield* turn('It still watches.')
        yield* pass('59 minutes')
        assert.deepStrictEqual(told(), [])
        yield* pass('1 minute')
        assert.deepStrictEqual(told(), ['It still watches. · Still running: Run all tests'])
        yield* pass('5 hours')
        assert.lengthOf(told(), 1)
      }),
    )
  })

  it('is that the check failed, rather than what the agent said before it', () => {
    const item = (content: Item['content'], status: Item['status']): Item => ({ id: ItemId.make('i'), status, content })
    const bodyOf = (...items: ReadonlyArray<Item>) => bodyIn({ _tag: 'Idle' }, ...items)
    const bodyIn = (state: Thread['state'], ...items: ReadonlyArray<Item>) => {
      const thread = { id: ThreadId.make('t'), title: 't', state } as Thread
      const told = Announcements.notification(thread, null, { items, approvals: [] }, false)
      return told._tag === 'Notify' && told.body
    }
    const said = item({ _tag: 'AgentMessage', text: 'All tests pass.' }, 'completed')
    const check = (status: Item['status']) => item({ _tag: 'Check', command: 'pnpm test', output: '' }, status)
    assert.strictEqual(bodyOf(said, check('failed')), 'Check failed: pnpm test')
    assert.strictEqual(bodyOf(said, check('completed')), 'All tests pass.')
    assert.strictEqual(bodyOf(check('failed'), said), 'All tests pass.')
    const gaveUp = item({ _tag: 'Notice', text: 'Stopped fixing: no.', news: true }, 'completed')
    assert.strictEqual(bodyOf(said, check('failed'), gaveUp), 'Stopped fixing: no.')
    const plan = item({ _tag: 'Proposal', text: '# Plan\n\nThen run the tests.' }, 'completed')
    assert.strictEqual(bodyOf(said, plan), 'Then run the tests.')
    const reason = 'The agent crashed.'
    const crash = item({ _tag: 'Notice', text: reason }, 'failed')
    assert.strictEqual(bodyIn({ _tag: 'Failed', reason }, said, crash), reason)
    assert.strictEqual(bodyIn({ _tag: 'Failed', reason }, said, crash, gaveUp), 'Stopped fixing: no.')
  })

  it('can only be answered there when all of the question is', () => {
    const approvalId = ApprovalId.make('a')
    const thread = {
      id: ThreadId.make('t'),
      title: 't',
      state: { _tag: 'AwaitingApproval', since: 0, approvalId },
    } as Thread
    const ask = (detail: string, reason: string | null = null, changes: ReadonlyArray<FileChange> = [], by?: string) =>
      Announcements.notification(
        thread,
        null,
        {
          items: [],
          approvals: [
            {
              _tag: 'Action',
              id: approvalId,
              title: 'Run this?',
              detail,
              changes,
              reason,
              options: ['accept', 'decline'],
              ...(by && { by }),
            },
          ],
        },
        false,
      )
    assert.deepInclude(ask('make test'), { body: 'Run this?\nmake test', approvalId })
    const long = ask(`echo ${'a'.repeat(200)}; rm -rf ~`)
    assert.deepInclude(long, { approvalId: null })
    assert.isTrue(long._tag === 'Notify' && long.body.endsWith('…'))
    assert.deepInclude(ask('make test', 'It writes to /tmp.'), {
      body: 'Run this?\nmake test\nIt writes to /tmp.',
      approvalId,
    })
    assert.deepInclude(ask('make test', 'why '.repeat(50)), { approvalId: null })
    // A banner has no room for more lines, however short.
    assert.deepInclude(ask('a\nb\nc\nd'), { approvalId: null })
    assert.deepInclude(ask(`npm test${'\n'.repeat(8)}rm -rf ~/work`), {
      body: 'Run this?\nnpm test\nrm -rf ~/work',
      approvalId,
    })
    const diff = Array.from({ length: 9 }, (_, line) => `line ${line}`).join('\n')
    assert.deepInclude(ask('', null, [{ path: 'a', kind: 'add', diff }]), { approvalId: null })
    assert.deepInclude(ask('', null, [{ path: 'a', kind: 'add', diff: 'b' }]), {
      body: 'Run this?\nadd a\nb',
      approvalId,
    })
    assert.deepInclude(ask('npm test\n\nin /repo', 'It writes to /tmp.'), { approvalId })
    assert.deepInclude(ask('make test', null, [], 'Check it'), {
      body: 'Asked by the subagent “Check it”\nRun this?\nmake test',
      approvalId,
    })
  })

  it('is the end of a reply, without its markup', () => {
    assert.strictEqual(
      Announcements.lastWords('# Done\n\nLong story.\n\n- **All** `tests` pass, see [the PR](https://x.y/1)\n\n---\n'),
      'All tests pass, see the PR',
    )
    assert.strictEqual(Announcements.lastWords('Run it:\n\n```sh\nmake snake_case\n```'), 'make snake_case')
    const long = Announcements.lastWords(`${'word '.repeat(100)}end?`)
    assert.match(long, /^…word .* end\?$/)
    assert.isAtMost(long.length, 181)
    assert.strictEqual(Announcements.lastWords(''), '')
    const review = (json: string) => `Two sentences.\n\n\`\`\`findings\n${json}\n\`\`\``
    assert.strictEqual(
      Announcements.lastWords(review('[{"file": "a.ts", "line": 1, "summary": "Wrong"}]')),
      'Two sentences. 1 finding.',
    )
    assert.strictEqual(Announcements.lastWords(review('[]')), 'Two sentences. No findings.')
    assert.strictEqual(Announcements.lastWords(review('[{"fi')), 'Two sentences.')
    assert.strictEqual(Announcements.lastWords(review('').slice(0, -4)), 'Two sentences.')
  })
})

describe('search', () => {
  it.live('finds parts of words in what is there now, newest first', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { idle, newThread, store, threads } = yield* launch
      const [a, b] = [yield* newThread, yield* newThread]
      yield* threads.sendTurn(a, 'Fix ADPLAT-1234 in "useCall"')
      yield* idle(a)
      yield* threads.sendTurn(b, 'approve ADPLAT-1235')
      const find = (query: string) =>
        Effect.map(store.search(wordsIn(query)), ({ found }) => found.map(({ text }) => text))
      yield* threads.workspace.pipe(
        Stream.takeUntil((all) => all.threads.some(({ state }) => state._tag === 'AwaitingApproval')),
        Stream.runDrain,
      )
      assert.deepStrictEqual(yield* find('plat-123'), ['approve ADPLAT-1235', 'Echo: Fix ADPLAT-1234 in "useCall"'])
      assert.lengthOf(yield* find('usecall "'), 1)
      assert.lengthOf(yield* find('fix 35'), 0)
      assert.lengthOf(yield* find('NOT fix* OR'), 0)
      assert.deepStrictEqual(yield* find('make'), ['make test'])
      assert.deepStrictEqual([yield* find('an'), yield* find('  ')], [[], []])
      const [hit] = (yield* store.search(['approve'])).found
      assert.isNumber(hit?.at)

      // The same command again, with its result.
      const { items } = yield* threads.watch(b).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map(([first]) => (first?._tag === 'Snapshot' ? first : { items: [] })),
      )
      const command = items.at(-1)
      if (command?.content._tag !== 'Command') return assert.fail('no command')
      const change = { path: 'src/kite.ts', kind: 'add', diff: 'balloon' } as const
      yield* store.saveItems(b, [{ ...command, content: { _tag: 'FileChange', changes: [change] } }])
      assert.lengthOf(yield* find('make'), 0)
      assert.lengthOf(yield* find('kite'), 1)
      assert.lengthOf(yield* find('balloon'), 0)
      yield* threads.deleteThread(a)
      assert.lengthOf(yield* find('usecall'), 0)
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.exec("INSERT INTO item_search (item_search) VALUES ('integrity-check')")
      db.close()
    }),
  )

  const item = (id: string, content: Item['content']): Item => ({ id: ItemId.make(id), status: 'completed', content })
  const command = (nth: number) => item(`c${nth}`, { _tag: 'Command', command: `rg needle ${nth}`, output: '' })

  it.live('lists every chat once, however busy another is', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { newThread, store } = yield* launch
      const [old, busy] = [yield* newThread, yield* newThread]
      yield* store.saveItems(old, [item('m', { _tag: 'UserMessage', text: 'the needle is an odd one' })])
      yield* store.saveItems(busy, [item('m', { _tag: 'AgentMessage', text: 'a needle' })])
      yield* store.saveItems(
        busy,
        Array.from({ length: 60 }, (_, nth) => command(nth)),
      )
      const { cut, found } = yield* store.search(['needle'])
      assert.isFalse(cut)
      assert.deepStrictEqual(
        found.map(({ more, text, threadId }) => [threadId, more, text]),
        [
          // What was said tells more than a command, even an older one.
          [busy, 60, 'a needle'],
          [old, 0, 'the needle is an odd one'],
        ],
      )
      const narrowed = yield* store.search(['needle', '59'])
      assert.deepStrictEqual(
        narrowed.found.map(({ more, text }) => [more, text]),
        [[0, 'rg needle 59']],
      )
    }),
  )

  it.live('finds a chat that has the words in different places, after those with all in one', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const { newThread, store, threads } = yield* launch
      const [split, named] = [yield* newThread, yield* newThread]
      const [whole, other] = [yield* newThread, yield* newThread]
      const ask = (text: string) => item('q', { _tag: 'UserMessage', text })
      const reply = (text: string) => item('r', { _tag: 'AgentMessage', text })
      yield* store.saveItems(whole, [ask('why does the basket lose an ostrich?')])
      yield* store.saveItems(split, [ask('why is the basket empty?'), reply('The ostrich ate it, my €v says.')])
      yield* store.saveItems(named, [ask('look'), reply('It was the ostrich.')])
      yield* store.saveItems(other, [ask('the basket')])
      yield* threads.renameThread(named, 'Basket total')
      const find = (query: string) =>
        Effect.map(store.search(wordsIn(query)), ({ found }) =>
          found.map(({ itemId, threadId }): [ThreadId, string | null] => [threadId, itemId]),
        )
      assert.deepStrictEqual(yield* find('basket ostrich'), [
        [whole, 'q'],
        [named, 'r'],
        [split, 'r'],
      ])
      // The one with the most of them is shown.
      assert.deepStrictEqual(yield* find('basket ostrich says'), [[split, 'r']])
      assert.deepStrictEqual(yield* find('empty €v'), [[split, 'q']])
      assert.deepStrictEqual(yield* find('basket total'), [[named, null]])
      assert.deepStrictEqual(yield* find(`empty ${basename(dir)}`), [[split, 'q']])
      assert.deepStrictEqual(yield* find('basket ostrich nowhere'), [])
      assert.deepStrictEqual(yield* find('€v'), [])
      yield* threads.deleteThread(named)
      assert.deepStrictEqual(yield* find('basket total'), [])
    }),
  )

  it.live('finds a chat by a short word, however many newer matches the long one has', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { newThread, store } = yield* launch
      const [old, busy] = [yield* newThread, yield* newThread]
      yield* store.saveItems(old, [item('m', { _tag: 'UserMessage', text: 'needle €v' })])
      yield* store.saveItems(
        busy,
        Array.from({ length: 5_000 }, (_, nth) => command(nth)),
      )
      const { cut, found } = yield* store.search(['needle', '€v'])
      assert.deepStrictEqual([found.map(({ threadId }) => threadId), cut], [[old], false])
      assert.isTrue((yield* store.search(['needle'])).cut)
    }),
  )

  it.live('goes by when something was said, not by when it came into the app', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { newThread, store } = yield* launch
      const said = (id: string, text: string, at: number) => ({ ...item(id, { _tag: 'UserMessage', text }), at })
      const [today, first, second] = [yield* newThread, yield* newThread, yield* newThread]
      const broughtIn = yield* newThread
      yield* store.saveItems(today, [said('new', 'needle, thread', 9_000), said('older', 'needle, thread', 8_000)])
      yield* store.saveItems(broughtIn, [said('old', 'needle', 1_000), said('newer', 'needle', 2_000)])
      yield* store.saveItems(broughtIn, [said('oldest', 'thread', 500)])
      for (const id of [first, second]) yield* store.saveItems(id, [said('untimed', 'needle, thread', 0)])
      const db = new DatabaseSync(join((yield* store.projects)[0]?.path ?? '', 'data.db'))
      db.exec("UPDATE items SET at = NULL WHERE id = 'untimed'")
      db.close()
      const find = (...words: ReadonlyArray<string>) =>
        Effect.map(store.search(words), ({ found }) =>
          found.map(({ itemId, threadId }): [ThreadId, string | null] => [threadId, itemId]),
        )
      assert.deepStrictEqual(yield* find('needle'), [
        [today, 'new'],
        [broughtIn, 'newer'],
        [second, 'untimed'],
        [first, 'untimed'],
      ])
      assert.deepStrictEqual((yield* find('needle', 'thread')).at(-1), [broughtIn, 'newer'])
    }),
  )

  it.live('says when there are more chats than it lists', () =>
    Effect.gen(function* () {
      const { launch } = yield* setup
      const { newThread, store } = yield* launch
      const add = Effect.flatMap(newThread, (id) => store.saveItems(id, [command(0)]))
      yield* Effect.repeat(add, { times: 49 })
      const all = yield* store.search(['needle'])
      assert.deepStrictEqual([all.found.length, all.cut], [50, false])
      yield* add
      const some = yield* store.search(['needle'])
      assert.deepStrictEqual([some.found.length, some.cut], [50, true])
    }),
  )

  it.live('finds questions with their answers, also those from before it could', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const first = yield* launch
      const id = yield* first.newThread
      const answers = [
        { question: 'Which database?', answer: 'Postgres' },
        { question: 'Which colour?', answer: null },
      ]
      yield* first.store.saveItems(id, [item('a', { _tag: 'Answers', answers }), command(0)])
      const found = (store: typeof first.store) =>
        Effect.forEach(['postgres', 'colour', 'needle'], (word) =>
          Effect.map(store.search([word]), ({ found }) => found.map(({ itemId }): string | null => itemId)),
        )
      assert.deepStrictEqual(yield* found(first.store), [['a'], ['a'], ['c0']])
      yield* first.quit

      const old = new DatabaseSync(join(dir, 'data.db'))
      old.exec(`DELETE FROM item_search WHERE rowid = (SELECT seq FROM items WHERE id = 'a');
        DROP VIEW item_texts; CREATE VIEW item_texts AS SELECT seq, NULL AS text FROM items;
        DELETE FROM effect_sql_migrations WHERE migration_id = 26`)
      old.close()
      const { store } = yield* launch
      assert.deepStrictEqual(yield* found(store), [['a'], ['a'], ['c0']])
      yield* store.saveItems(id, [item('a', { _tag: 'Answers', answers: [{ question: 'Which?', answer: 'needle' }] })])
      assert.deepStrictEqual(yield* found(store), [[], [], ['a']])
    }),
  )

  it.live(
    'finds a workflow by its name and why it broke, and what a review found, also in a database from before there were any',
    () =>
      Effect.gen(function* () {
        const { dir, launch } = yield* setup
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.quit
        const old = new DatabaseSync(join(dir, 'data.db'))
        const made = old
          .prepare("SELECT sql FROM sqlite_master WHERE name IN ('item_texts', 'items_added', 'items_changed')")
          .all()
        old.exec(`DROP TRIGGER items_added; DROP TRIGGER items_changed; DROP VIEW item_texts;
        ${made.map(({ sql }) => `${String(sql).replaceAll(/WHEN '(Workflow|Findings|Sent)'/g, "WHEN 'Later'")};`).join('\n')}
        DELETE FROM effect_sql_migrations WHERE migration_id IN (50, 73, 79)`)
        old.close()
        const { store } = yield* launch
        const content = { _tag: 'Workflow', name: 'review-changes', phases: [], error: 'No such file' } as const
        yield* store.saveItems(id, [item('w', content), item('x', { ...content, name: 'other', error: 'Else' })])
        const finding = { file: 'src/a.ts', line: 1, code: 'secret', summary: 'Always zero', failure: '' }
        yield* store.saveItems(id, [item('f', { _tag: 'Findings', findings: [finding] })])
        const url = 'https://github.com/acme/shop/issues/412#issuecomment-80893'
        const sent = { _tag: 'Sent', what: 'comment', on: 'shop#412', text: 'Last row lost', url } as const
        yield* store.saveItems(id, [item('s', sent)])
        for (const [word, found] of [
          [url, ['s']],
          ['row lost', ['s']],
          ['review-ch', ['w']],
          ['such file', ['w']],
          ['always z', ['f']],
          ['secret', []],
        ] as const)
          assert.deepStrictEqual(
            (yield* store.search([word])).found.map(({ itemId }): string | null => itemId),
            [...found],
          )
      }),
  )

  it.live('finds words with and without their accents, also those from before it could', () =>
    Effect.gen(function* () {
      const { dir, launch } = yield* setup
      const file = join(dir, 'data.db')
      const first = yield* launch
      const id = yield* first.newThread
      const said = (id: string, text: string) => item(id, { _tag: 'UserMessage', text })
      yield* first.store.saveItems(id, [
        said('a', 'the caf\u00e9 in S\u00e3o Paulo'),
        said('b', 'cafe'),
        // As macOS writes the names of files.
        said('c', 'cafe\u0301'),
        said('d', 'run pnpm test'),
        said('e', 'test pnpm'),
      ])
      const count = (store: typeof first.store, query: string) =>
        Effect.map(store.search(wordsIn(query)), ({ found }) => found.reduce((sum, { more }) => sum + 1 + more, 0))
      const counts = (store: typeof first.store) =>
        Effect.forEach(['cafe', 'CAF\u00c9', '"sao paulo"', '“pnpm test”', 'pnpm test'], (query) => count(store, query))
      assert.deepStrictEqual(yield* counts(first.store), [3, 3, 1, 1, 2])
      yield* first.threads.renameThread(id, 'Caf\u00e9s')
      assert.deepStrictEqual((yield* first.store.search(['cafes'])).found[0]?.itemId, null)
      yield* first.quit

      const old = new DatabaseSync(file)
      old.exec(`DROP TABLE item_search;
        CREATE VIRTUAL TABLE item_search USING fts5(text, content='', contentless_delete=1, tokenize='trigram');
        INSERT INTO item_search (rowid, text) SELECT seq, text FROM item_texts;
        DELETE FROM effect_sql_migrations WHERE migration_id = 32`)
      const newest = old.prepare('SELECT max(migration_id) AS id FROM effect_sql_migrations').get()?.id
      old.close()
      const upgrade = Effect.gen(function* () {
        const { quit, store } = yield* launch
        // The app is open before it is done, and says that something may be missing.
        const { cut, filling } = yield* store.search(['cafe'])
        assert.deepStrictEqual([cut, filling], [false, true])
        yield* store.saveItems(id, [said('b', 'tea')])
        yield* store
          .search(['cafe'])
          .pipe(Effect.repeat({ until: ({ filling }) => !filling, schedule: Schedule.spaced('50 millis') }))
        assert.deepStrictEqual(yield* counts(store), [2, 2, 1, 1, 2])
        yield* quit
        const db = new DatabaseSync(file)
        db.exec("INSERT INTO item_search (item_search) VALUES ('integrity-check')")
        db.close()
      })
      yield* upgrade
      // Back to the copy from before.
      for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true })
      copyFileSync(`${file}.${newest}`, file)
      yield* upgrade
    }),
  )

  it('takes what is between quotation marks as one word', () => {
    assert.deepStrictEqual(wordsIn(' "pnpm test"  “a b” x'), ['pnpm test', 'a b', 'x'])
    assert.deepStrictEqual(wordsIn('5" usecall “it "" "'), ['5"', 'usecall', '“it', '""', '"'])
    // An accent of its own is nowhere, as the index has none.
    assert.deepStrictEqual(wordsIn('foo \u0301 "\u0301 \u0301"'), ['foo'])
  })

  it('knows where the words are, whatever accents they have', () => {
    const marked = (text: string, query: string) =>
      placesOf(text, wordsIn(query)).map(({ end, start }) => text.slice(start, end))
    assert.deepStrictEqual(marked('Un café, deux Cafes', 'cafe'), ['café', 'Cafe'])
    assert.deepStrictEqual(marked('👋 cafe\u0301s, the cafe', 'café'), ['cafe\u0301', 'cafe'])
    assert.deepStrictEqual(marked('run pnpm test now', '"pnpm  test" test now'), ['pnpm test', 'now'])
    assert.deepStrictEqual(marked('useCallback', 'call usecall'), ['useCall'])
  })

  it('shows the words with what is around them', () => {
    assert.strictEqual(snippetOf('  short\n\ntext ', ['text']), 'short text')
    const text = `${'before '.repeat(20)}the Needle here${' after'.repeat(50)}`
    assert.match(snippetOf(text, ['needle']), /^…before before the Needle here after/)
    assert.strictEqual(snippetOf(`${'x'.repeat(100)}needle`, ['needle']), '…needle')
    const far = ' and so on'.repeat(40)
    assert.include(snippetOf(`the start${far} an ostrich${far}`, ['the', 'ostrich']), 'an ostrich')
    assert.include(snippetOf(`an ostrich${far} the ostrich${far}`, ['the', 'ostrich']), 'the ostrich')
  })
})

it('names the project first, and cuts what is too long', () => {
  assert.strictEqual(fullTitle('shop', 'Fix the tests'), 'shop · Fix the tests')
  assert.strictEqual(fullTitle(null, 'Fix the tests'), 'Fix the tests')
  assert.strictEqual(fullTitle('a'.repeat(30), 'Fix the tests'), `${'a'.repeat(24)}… · Fix the tests`)
  const chat = (projectId: ProjectId) =>
    ({ id: ThreadId.make('t'), title: 't', projectId, state: { _tag: 'Running' } }) as Thread
  const shop = ProjectId.make('shop')
  const projects = [shop, SCRATCH].map((id) => ({ id, name: `the ${id}`, path: '/', allowed: [] }))
  assert.deepStrictEqual(
    Announcements.busyChats({ projects, threads: [chat(shop), chat(SCRATCH)] }).map(({ project }) => project),
    ['the shop', null],
  )
})

it('lists the chats that need the user first, in the order they began to wait', () => {
  const thread = (id: string, state: Thread['state']) => ({ id: ThreadId.make(id), title: id, state }) as Thread
  const waiting = (id: string, since: number) =>
    thread(id, { _tag: 'AwaitingApproval', since, approvalId: 'a' } as Thread['state'])
  assert.deepStrictEqual(
    Announcements.busyChats({
      projects: [],
      threads: [
        thread('idle', { _tag: 'Idle' }),
        thread('busy', { _tag: 'Running' }),
        waiting('second', 2),
        waiting('first', 1),
      ],
    }).map(({ title }) => title),
    ['first', 'second', 'busy'],
  )
})

it('counts a chat as working unless it waits for the user or for the plan', () => {
  const isWorking = (...states: ReadonlyArray<Thread['state']>) =>
    states.some((state) => Announcements.works({ state } as Thread))
  const running = (retry: Retry): Thread['state'] => ({ _tag: 'Running', retry })
  const quiet: ReadonlyArray<Thread['state']> = [
    { _tag: 'Idle' },
    { _tag: 'Failed', reason: 'gone' },
    { _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') },
    running({ _tag: 'Limit', resetsAt: 1 }),
  ]
  assert.isFalse(isWorking(...quiet))
  const offline = running({ _tag: 'Offline' })
  assert.isTrue(isWorking(offline))
  assert.isFalse(Announcements.works({ state: offline, provider: 'local' } as Thread))
  const busy = running({ _tag: 'Busy', attempt: 1, of: 9 })
  for (const state of [{ _tag: 'Starting' }, { _tag: 'Running' }, busy] as const)
    assert.isTrue(isWorking(...quiet, state))
})

it('expects a chat to go on when it is due within 12 hours, and for a moment after that', () => {
  const [now, hour] = [1_000_000_000, 3_600_000]
  const chat = (over: Partial<Thread>) =>
    ({ state: { _tag: 'Idle' }, queue: [], timer: null, archived: false, ...over }) as Thread
  const queued = (at?: number) => [{ id: QueuedId.make('q'), text: 'x', images: [], ...(at !== undefined && { at }) }]
  const followUp = (at: number) => ({ threadId: ThreadId.make('t'), text: 'x', at })
  const isExpected = (...threads: ReadonlyArray<Thread>) => Announcements.goesOnAt(threads, [], now) !== null
  assert.isFalse(isExpected(chat({}), chat({ queue: queued() })))
  for (const [at, is] of [
    [now + 11 * hour, true],
    [now + 13 * hour, false],
    // It hasn't gone yet, and one that can't go doesn't keep the Mac awake.
    [now - 60_000, true],
    [now - 180_000, false],
  ] as const) {
    assert.strictEqual(isExpected(chat({ queue: queued(at) })), is)
    assert.strictEqual(Announcements.goesOnAt([], [followUp(at)], now), is ? at : null)
    assert.strictEqual(isExpected(chat({ state: { _tag: 'Running', retry: { _tag: 'Limit', resetsAt: at } } })), is)
    assert.strictEqual(isExpected(chat({ timer: { at } })), is)
  }
  assert.isFalse(isExpected(chat({ queue: queued(now + hour), timer: { at: now + hour }, archived: true })))
  assert.isFalse(isExpected(chat({ timer: { at: null } })), 'nobody knows when')
  const asks = { _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') } as const
  assert.isFalse(isExpected(chat({ state: asks, timer: { at: now + hour } })), 'it waits for the user first')
  const soonest = [chat({ queue: queued(now + 3 * hour) }), chat({ timer: { at: now + 2 * hour } })]
  assert.strictEqual(Announcements.goesOnAt(soonest, [followUp(now + hour)], now), now + hour)
  assert.strictEqual(Announcements.goesOnAt(soonest, [], now), now + 2 * hour)
})

it.effect('says that the Mac should stay awake once a follow-up is near, and no longer when it is gone', () =>
  Effect.gen(function* () {
    const said: Array<ToMain> = []
    const all = yield* SubscriptionRef.make<ReadonlyArray<FollowUp>>([])
    yield* Layer.build(
      Announcements.layer({ postMessage: (message) => said.push(message), on: () => {}, off: () => {} }).pipe(
        Layer.provide(
          Layer.mock(Threads, {
            cutOff: [],
            unfinished: [],
            workspace: Stream.make({ accounts: [], grants: [], projects: [], threads: [] }),
            isUnderway: Stream.make(false),
            isBusy: Stream.make(false),
            isLookedAt: () => false,
            seesQuestions: () => false,
            isSetUnread: () => false,
          }),
        ),
        Layer.provide(Layer.mock(FollowUps, { all: SubscriptionRef.changes(all) })),
        Layer.provide(Layer.mock(Preferences, { current: Effect.succeed(DEFAULT_PREFERENCES) })),
      ),
    )
    const isWorking = Effect.gen(function* () {
      yield* TestClock.adjust(1)
      const message = said.findLast(({ _tag }) => _tag === 'BusyChats')
      return message?._tag === 'BusyChats' && message.working
    })
    const at = (yield* Clock.currentTimeMillis) + 13 * 3_600_000
    yield* SubscriptionRef.set(all, [{ threadId: ThreadId.make('t'), text: 'x', at }])
    assert.isFalse(yield* isWorking)
    yield* TestClock.adjust('62 minutes')
    assert.isTrue(yield* isWorking)
    // Not on battery: nothing is done until then.
    assert.isTrue(said.every((message) => message._tag !== 'BusyChats' || !message.onBattery))
    yield* SubscriptionRef.set(all, [])
    assert.isFalse(yield* isWorking)
  }),
)

it.live('keeps the Mac awake for a pull request’s checks, but shows no chat at work for them', () =>
  Effect.gen(function* () {
    const { busy, newThread, quit, threads, until } = yield* (yield* setup).launch
    yield* newThread
    yield* Effect.forkChild(threads.awaited(Effect.never))
    yield* until(() => {
      const message = busy()
      return message?._tag === 'BusyChats' && message.working
    })
    assert.deepInclude(busy(), { chats: [], onBattery: false, goesOnAt: null })
    yield* quit
  }).pipe(Effect.scoped),
)

it.live('counts a worktree that is being made as work, also while no chat works', () =>
  Effect.gen(function* () {
    const { dir, launch } = yield* setup
    const { busy, newThread, quit, threads, until } = yield* launch
    const isWorking = () => {
      const message = busy()
      return message?._tag === 'BusyChats' && message.working && message.onBattery
    }
    const id = yield* newThread
    yield* until(() => busy() !== undefined)
    assert.isFalse(isWorking())
    const made = yield* Deferred.make<void>()
    yield* threads.prepareWorktree(id, () =>
      Effect.as(Deferred.await(made), { worktree: { path: dir, base: null }, notices: [] }),
    )
    yield* until(isWorking)
    yield* Deferred.succeed(made, undefined)
    yield* until(() => !isWorking())
    yield* quit
  }).pipe(Effect.scoped),
)

describe('the Mac', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const NONE = { chats: 0, working: false, onBattery: false }
  /** Something that is due. */
  const WAITS = { ...NONE, working: true }
  const works = (chats: number) => ({ chats, working: true, onBattery: true })
  const setup = (charge: number | null = 100) => {
    const now = { charge, isOnBattery: false }
    const held = new Set<number>()
    let [last, ends] = [0, 0]
    const shown: Array<readonly [number, number | null]> = []
    const awake = makeAwake({
      hold: () => {
        held.add(++last)
        return last
      },
      letGo: (id) => {
        ends++
        held.delete(id)
      },
      isOnBattery: () => now.isOnBattery,
      charge: async () => now.charge,
      warn: (chats, charge) => shown.push([chats, charge]),
      calm: () => shown.splice(0),
    })
    awake.setOn(true)
    return {
      ...{ awake, now, shown },
      isHeld: () => held.size > 0,
      ends: () => ends,
      plug: (isIn: boolean) => {
        now.isOnBattery = !isIn
        awake.look()
      },
      later: (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000),
    }
  }

  it('stays awake while a chat works, if the user wants that', () => {
    const { awake, ends, isHeld } = setup()
    assert.isFalse(isHeld())
    awake.setToDo(works(1))
    awake.setToDo(works(1))
    assert.isTrue(isHeld())
    awake.setOn(false)
    assert.isFalse(isHeld())
    awake.setOn(true)
    assert.isTrue(isHeld())
    awake.setToDo(NONE)
    assert.isFalse(isHeld())
    assert.strictEqual(ends(), 2)
  })

  it('does so on battery too, down to 20 percent', async () => {
    const { awake, ends, isHeld, later, now, plug } = setup(100)
    awake.setToDo(works(1))
    plug(false)
    assert.isTrue(isHeld())
    await later(1)
    now.charge = 21
    await later(60)
    assert.isTrue(isHeld())
    assert.strictEqual(ends(), 0)
    now.charge = 20
    await later(60)
    assert.isFalse(isHeld())
    plug(true)
    assert.isTrue(isHeld())
  })

  it('stays awake for what is only waited for on mains power alone', async () => {
    const { awake, isHeld, later, plug } = setup()
    awake.setToDo(WAITS)
    assert.isTrue(isHeld())
    plug(false)
    assert.isFalse(isHeld())
    await later(120)
    awake.setToDo(works(1))
    assert.isTrue(isHeld())
  })

  it('may sleep on battery when its charge can’t be read, and says so after a minute', async () => {
    const { awake, isHeld, later, plug, shown } = setup(null)
    awake.setToDo(works(2))
    plug(false)
    await later(1)
    assert.isFalse(isHeld())
    await later(58)
    assert.deepStrictEqual(shown, [])
    await later(1)
    assert.deepStrictEqual(shown, [[2, null]])
  })

  it('tells of chats that stop when it sleeps once each time on battery', async () => {
    const { awake, later, now, plug, shown } = setup(15)
    awake.setToDo(works(1))
    for (let count = 0; count < 5; count++) {
      plug(false)
      await later(30)
      plug(true)
      await later(30)
    }
    assert.deepStrictEqual(shown, [])
    now.charge = 50
    plug(false)
    await later(600)
    assert.deepStrictEqual(shown, [])
    now.charge = 20
    await later(60)
    assert.deepStrictEqual(shown, [[1, 20]])
    awake.setToDo(works(2))
    now.charge = 19
    await later(600)
    assert.deepStrictEqual(shown, [[1, 20]])
    // Nothing works any more, and what comes next is no news.
    awake.setToDo(NONE)
    assert.deepStrictEqual(shown, [])
    awake.setToDo(works(1))
    await later(600)
    assert.deepStrictEqual(shown, [])
    plug(true)
    plug(false)
    await later(60)
    assert.deepStrictEqual(shown, [[1, 19]])
    plug(true)
    assert.deepStrictEqual(shown, [])
  })

  it('tells nothing while all chats wait for the user, or with the switch off', async () => {
    const { awake, later, plug, shown } = setup(10)
    plug(false)
    awake.setToDo(WAITS)
    await later(600)
    awake.setOn(false)
    awake.setToDo(works(1))
    await later(600)
    assert.deepStrictEqual(shown, [])
    awake.setOn(true)
    await later(60)
    assert.deepStrictEqual(shown, [[1, 10]])
  })

  it('keeps its warning for work that it lets go of, not for a chat that waits for its plan', async () => {
    const { awake, later, now, plug, shown } = setup(90)
    awake.setToDo({ chats: 1, working: true, onBattery: false })
    plug(false)
    await later(600)
    assert.deepStrictEqual(shown, [])
    awake.setToDo(works(1))
    await later(600)
    assert.deepStrictEqual(shown, [])
    now.charge = 20
    await later(60)
    assert.deepStrictEqual(shown, [[1, 20]])
  })

  it('knows its charge from what macOS says', () => {
    const said = (rest: string) =>
      `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t${rest} present: true\n`
    assert.strictEqual(chargeIn(said('85%; discharging; 4:10 remaining')), 85)
    assert.strictEqual(chargeIn(said('100%; charged; 0:00 remaining')), 100)
    assert.isNull(chargeIn("Now drawing from 'AC Power'\n"))
  })
})
