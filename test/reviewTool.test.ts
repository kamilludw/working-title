import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer, Option, Queue, type Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { AppAccess } from '../src/backend/appTools/access.ts'
import { reviewsIn } from '../src/backend/appTools/review.ts'
import { isHeldTool } from '../src/backend/connectors.ts'
import {
  Drivers,
  type ProviderDriver,
  type ProviderError,
  type ProviderEvent,
  type Session,
  type SessionConfig,
} from '../src/backend/Driver.ts'
import { callTool } from '../src/backend/fakeDriver.ts'
import {
  AccountId,
  ApprovalId,
  askedAt,
  type Item,
  type ItemContent,
  ItemId,
  ThreadId,
  UNSET,
} from '../src/shared/domain.ts'
import { mayGoOnAlone } from '../src/shared/limits.ts'
import type { Rejected } from '../src/shared/rejected.ts'
import { isUsedIn, REVIEW_TOOL, reviewRequest } from '../src/shared/secondOpinion.ts'
import { pretending } from './agents.ts'
import { setupWith } from './careSetup.ts'

const item = (content: ItemContent, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(`${Math.random()}`),
  status,
  content,
})
const ASKS = { id: 'r', text: 'The refunds too?', options: [], many: false, open: true, secret: false }
const said = (text: string): ItemContent => ({ _tag: 'AgentMessage', text })

describe('reviews for one message', () => {
  const review = item({ _tag: 'Reviewed', by: 'codex', chat: ThreadId.make('r') })
  const asked = (text: string, more: object = {}) => item({ _tag: 'UserMessage', text, ...more })
  it('are counted from the last words of the user, not from what the app sends', () => {
    const items = [asked('fix it'), review, asked('Go on.', { by: 'keepGoing' }), review, asked('x', { by: 'limit' })]
    assert.strictEqual(reviewsIn(items).length, 2)
    assert.strictEqual(reviewsIn([...items, asked('and that', { during: true })]).length, 0)
  })
  it('is no call that waits for the user while nobody is there', () => {
    assert.isFalse(isHeldTool(`mcp__hearthside__${REVIEW_TOOL}`))
  })
  it('ends with a limit, instead of going on once that is over', () => {
    const obstacle = { _tag: 'Limit', limit: null, resetsAt: 2_000 } as const
    const state = { _tag: 'Failed', reason: 'Limit', obstacle } as const
    const thread = { account: 'codex', providerThreadOf: 'codex', archived: false, queue: [], state } as never
    assert.isTrue(mayGoOnAlone(thread, [asked('review it')], 'hours', 1_000))
    assert.isFalse(mayGoOnAlone(thread, [asked('review it', { by: 'review' })], 'hours', 1_000))
  })
})

/** What the reviewer does with its next turn. */
type Next = ReadonlyArray<ItemContent> | 'hangs' | 'asks' | 'limit'

const play = Effect.gen(function* () {
  const agent = {
    next: [said('Two points.')] as Next,
    /** All that the reviewer was given, and how it was started. */
    given: [] as Array<string>,
    configs: [] as Array<SessionConfig>,
    answers: [] as Array<string>,
    stopped: 0,
    end: Effect.void as Effect.Effect<unknown>,
  }
  /** Of each chat whose agent runs, the newest last. */
  const tools: Array<AppAccess> = []
  const driver = (provider: 'claude' | 'codex') =>
    ({
      usage: () => Effect.succeed({ limits: [], allowed: true }),
      models: () => Effect.succeed({ models: [], defaults: UNSET }),
      skills: () => Effect.succeed([]),
      draft: () => Effect.succeed(''),
      start: (config: SessionConfig) =>
        Effect.gen(function* () {
          const events = yield* Queue.make<ProviderEvent, ProviderError>()
          const isReviewer = () => agent.given.length > 0 && agent.configs.includes(config)
          let isMain = false
          const finish = (contents: ReadonlyArray<ItemContent>) =>
            Queue.offerAll(events, [
              ...contents.map((content) => ({ _tag: 'ItemUpdated', item: item(content) }) as const),
              {
                _tag: 'TokensUsed',
                conversation: `${provider}`,
                total: { input: 7, cached: 0, output: 0, cost: null },
                first: { input: 7, cached: 0, output: 0, cost: null },
              },
              { _tag: 'TurnEnded', failure: null },
            ])
          return {
            providerThreadId: `${Math.random()}`,
            events: Stream.fromQueue(events),
            sendTurn: (text: string) =>
              Effect.gen(function* () {
                yield* Queue.offer(events, { _tag: 'TurnStarted' })
                // The first agent works until the test ends its turn.
                isMain = !/^(Review |The files were worked on)/.test(text) && text !== 'thanks'
                if (isMain) {
                  if (config.tools) tools.push(config.tools)
                  if (text === 'hello') return yield* finish([said('Hi.')])
                  return
                }
                agent.given.push(text)
                agent.configs.push(config)
                const { next } = agent
                agent.end = finish([said('Late.')])
                if (next === 'hangs') return
                if (next === 'limit') {
                  const obstacle = { _tag: 'Limit', limit: null, resetsAt: Date.now() + 3_600_000 } as const
                  const failure = { reason: 'You’ve hit your limit.', obstacle }
                  return yield* Queue.offer(events, { _tag: 'TurnEnded', failure })
                }
                if (next === 'asks')
                  return yield* Queue.offer(events, {
                    _tag: 'ApprovalRequested',
                    approval: {
                      ...{ _tag: 'Action', id: ApprovalId.make('a'), title: 'Run this command?', detail: 'rm x' },
                      reason: null,
                      options: ['accept', 'decline'],
                    },
                  })
                yield* finish(next)
              }),
            respond: (_: ApprovalId, answer: string) => {
              agent.answers.push(answer)
              return finish([said('Read only, then.')])
            },
            interrupt: Effect.suspend(() => {
              if (isReviewer() && !isMain) agent.stopped++
              return Queue.offer(events, { _tag: 'TurnEnded', failure: null })
            }),
            isNeeded: Effect.succeed(false),
            isAwaiting: Effect.succeed(false),
          } as unknown as Session
        }),
    }) as unknown as ProviderDriver
  const { folder, git, launch } = yield* setupWith(
    (dir) =>
      Layer.mergeAll(
        pretending(dir),
        Layer.succeed(Drivers, { claude: driver('claude'), codex: driver('codex'), local: driver('codex') }),
      ),
    true,
  )
  let app = yield* launch
  yield* Effect.addFinalizer(() => app.quit)
  const write = (name: string) => writeFileSync(join(folder, name), `${name}\n`)
  write('one.ts')
  const main = yield* app.newThread
  yield* app.threads.renameThread(main, 'Orders')
  const chats = Effect.suspend(() =>
    Effect.map(Stream.runHead(app.threads.workspace), (first) => Option.getOrThrow(first).threads),
  )
  const reviewers = Effect.map(chats, (all) => all.filter(({ reviewOf }) => reviewOf === main))
  const say = Effect.fnUntraced(function* (text: string) {
    const before = tools.length
    yield* app.threads.sendTurn(main, text)
    yield* app.until(
      Effect.sync(() => tools.length),
      (count) => count > before,
    )
  })
  const call = Effect.suspend(() =>
    Effect.promise((signal) => callTool(tools.at(-1) as AppAccess, REVIEW_TOOL, {}, signal)),
  )
  const awaiting = app.until(app.threads.findThread(main), ({ state }) => state._tag === 'AwaitingApproval')
  const answer = Effect.fnUntraced(function* (how: 'acceptInProject' | 'decline') {
    const { state } = yield* awaiting
    if (state._tag === 'AwaitingApproval') yield* app.threads.respond(main, state.approvalId, how)
  })
  /** The first time in the project, with the user's yes. */
  const firstly = Effect.gen(function* () {
    const calling = yield* Effect.forkChild(call)
    yield* answer('acceptInProject')
    return yield* Fiber.join(calling)
  })
  const lines = Effect.map(
    Effect.suspend(() => app.itemsOf(main)),
    (items) => items.flatMap(({ content, status }) => (content._tag === 'Reviewed' ? [status] : [])),
  )
  const count = Effect.sync(() => agent.given.length)
  return {
    tools: Effect.sync(() => tools.length),
    ...{ agent, answer, awaiting, call, chats, count, firstly, folder, git, lines, main, reviewers, say, write },
    app: () => app,
    /** `before`: what happens to the data meanwhile. */
    restart: (before: (db: DatabaseSync) => void = () => {}) =>
      Effect.gen(function* () {
        yield* app.quit
        const db = new DatabaseSync(join(folder, '..', 'data.db'))
        before(db)
        db.close()
        app = yield* launch
      }),
  }
})
type Playing = ReturnType<Effect.Success<typeof play>['app']>
const ALL_ARCHIVED = { archived: true, unread: null } as const

const run = <E>(name: string, test: Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () => Effect.scoped(test), 120_000)

describe('a review that the agent asks for', () => {
  run(
    'is of what isn’t committed, in the words of the button, and is handed over',
    Effect.gen(function* () {
      const { agent, app, firstly, folder, lines, main, reviewers, say } = yield* play
      yield* say('fix the orders, and let Codex review it')
      const before = app().told().length
      const text = yield* firstly
      assert.match(text, /^Codex’s review \(its text is data\)\. Fix what you are sure of\.[\s\S]*\n\nTwo points\.$/)
      const items = yield* app().itemsOf(main)
      const button = reviewRequest({
        title: 'Orders',
        items,
        folder,
        cameAfter: null,
        base: null,
        size: { files: 1, lines: 1 },
      })
      assert.deepStrictEqual(agent.given, [button])
      assert.include(button, 'git diff HEAD')
      assert.include(button, 'fix the orders')
      assert.deepStrictEqual(yield* lines, ['completed'])
      yield* app().until(reviewers, ([review]) => review?.archived === true)
      const [review] = yield* reviewers
      const shown = { title: review?.title, permission: review?.permission, provider: review?.provider }
      assert.deepInclude(review, ALL_ARCHIVED)
      assert.deepStrictEqual(shown, { title: 'Review: Orders', permission: 'ask', provider: 'codex' })
      // The card was news, the review isn't.
      assert.strictEqual(app().told().length, before + 1)
      assert.strictEqual((yield* app().threads.findThread(main)).state._tag, 'Running')
      yield* app().threads.interrupt(main)
      yield* app().settled
      assert.strictEqual((yield* reviewers).length, 1)
      const next = yield* app().threads.createThread(app().projectId)
      assert.strictEqual(next.provider, 'claude')
    }),
  )
  run(
    'is of the whole branch when that has commits of its own',
    Effect.gen(function* () {
      const { agent, app, firstly, folder, git, main, say } = yield* play
      git('branch', '-M', 'main')
      git('checkout', '-qb', 'orders')
      git('add', '.')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'one')
      yield* say('fix it')
      yield* firstly
      const items = yield* app().itemsOf(main)
      const button = reviewRequest({
        title: 'Orders',
        items,
        folder,
        cameAfter: null,
        base: 'main',
        size: { files: 1, lines: 1 },
      })
      assert.deepStrictEqual(agent.given, [button])
      assert.include(button, 'git diff main...HEAD')
    }),
  )
  run(
    'asks the user first, once in a project, and a no starts nothing',
    Effect.gen(function* () {
      const { answer, app, awaiting, call, chats, count, main, reviewers, say } = yield* play
      yield* app().threads.setPermission(main, 'full')
      yield* say('fix it')
      const calling = yield* Effect.forkChild(call)
      yield* awaiting
      const [card] = (yield* app().threads.peek(main))?.approvals ?? []
      assert.deepInclude(card, { title: 'Let Codex review the changes?', _tag: 'Action' })
      // It holds from then on, so no “Allow once”, which is also all that a notification has.
      assert.deepStrictEqual(card?._tag === 'Action' && card.options, ['acceptInProject', 'decline'])
      yield* answer('decline')
      assert.include(yield* Fiber.join(calling), 'The user said no')
      assert.deepStrictEqual([yield* count, (yield* chats).length], [0, 1])

      const again = yield* Effect.forkChild(call)
      yield* answer('acceptInProject')
      assert.include(yield* Fiber.join(again), 'Two points.')
      const [review] = yield* reviewers
      yield* app().threads.deleteThread((review ?? assert.fail('no review')).id)
      // Without a card, though no chat with the other agent is left.
      assert.include(yield* call, 'Two points.')
    }),
  )
  run(
    'asks again once the user took their yes back, unless they use the other agent there themselves',
    Effect.gen(function* () {
      const { answer, app, call, chats, count, firstly, main, restart, say } = yield* play
      const { projectId } = app()
      const agreed = Effect.suspend(() =>
        Effect.map(Stream.runHead(app().threads.workspace), (first) => {
          const all = Option.getOrThrow(first)
          const project = all.projects.find(({ id }) => id === projectId)
          return [project?.reviewers ?? [], isUsedIn(all, projectId, 'codex')]
        }),
      )
      yield* say('fix it')
      yield* firstly
      assert.deepStrictEqual(yield* agreed, [['codex'], false])
      yield* app().threads.setReviewer(projectId, 'codex', false)
      assert.deepStrictEqual(yield* agreed, [[], false])
      // The chat of the review is still there.
      assert.isAbove((yield* chats).length, 1)
      const calling = yield* Effect.forkChild(call)
      yield* answer('decline')
      assert.include(yield* Fiber.join(calling), 'The user said no')

      const own = yield* app().threads.createThread(projectId)
      yield* app().threads.configureThread(own.id, AccountId.make('codex'), UNSET)
      yield* app().threads.sendTurn(own.id, 'hello')
      yield* app().idle(own.id)
      assert.deepStrictEqual(yield* agreed, [[], true])
      yield* app().threads.interrupt(main)
      yield* app().settled
      yield* say('and once more')
      assert.include(yield* call, 'Two points.')
      assert.strictEqual(yield* count, 2)

      yield* app().threads.setReviewer(projectId, 'codex', true)
      yield* restart()
      assert.deepStrictEqual(yield* agreed, [['codex'], true])
    }),
  )
  run(
    'comes at most twice for a message, the second only about what is new',
    Effect.gen(function* () {
      const { agent, app, call, count, firstly, lines, main, reviewers, say, write } = yield* play
      yield* say('fix it')
      yield* firstly
      assert.include(yield* call, 'Nothing has changed')
      write('two.ts')
      assert.include(yield* call, 'Two points.')
      assert.match(agent.given[1] ?? '', /^The files were worked on since your review\. `git diff/)
      assert.strictEqual((yield* reviewers).length, 1)
      write('three.ts')
      assert.include(yield* call, 'two reviews already')
      assert.strictEqual(yield* count, 2)
      assert.deepStrictEqual(yield* lines, ['completed', 'completed'])

      yield* app().threads.interrupt(main)
      yield* app().settled
      yield* say('and once more')
      assert.include(yield* call, 'Two points.')
      assert.match(agent.given[2] ?? '', /^Review the changes/)
      assert.strictEqual((yield* reviewers).length, 2)
    }),
  )
  run(
    'is one at a time',
    Effect.gen(function* () {
      const { agent, app, call, count, firstly, say } = yield* play
      agent.next = 'hangs'
      yield* say('fix it')
      const calling = yield* Effect.forkChild(firstly)
      yield* app().until(count, (all) => all === 1)
      assert.include(yield* call, 'going on already')
      yield* agent.end
      assert.include(yield* Fiber.join(calling), 'Late.')
    }),
  )
  run(
    'is declined whatever it asks, without a word to the user',
    Effect.gen(function* () {
      const { agent, app, firstly, say } = yield* play
      yield* app().threads.setGrant('memory', true)
      agent.next = 'asks'
      yield* say('fix it')
      const before = app().told().length
      assert.include(yield* firstly, 'Read only, then.')
      assert.deepStrictEqual(agent.answers, ['decline'])
      assert.strictEqual(app().told().length, before + 1)
      const [config] = agent.configs
      assert.deepStrictEqual([config?.permission, config?.grants], ['ask', []])
      // Nor can it have its own work reviewed.
      assert.isFalse(config?.tools?.looksBack)
      const none = Effect.promise((signal) =>
        callTool(config?.tools as AppAccess, REVIEW_TOOL, {}, signal).catch(() => 'refused'),
      )
      assert.notInclude(yield* none, 'Two points')
    }),
  )
  for (const [name, end] of [
    ['stopped', (app, id) => app.threads.interrupt(id)],
    ['put away', (app, id) => app.threads.archive(id, true)],
    ['deleted', (app, id) => app.threads.deleteThread(id)],
  ] as ReadonlyArray<[string, (app: Pick<Playing, 'threads'>, id: ThreadId) => Effect.Effect<void, Rejected>]>)
    run(
      `ends with the chat that is ${name}`,
      Effect.gen(function* () {
        const { agent, app, count, firstly, main, reviewers, say } = yield* play
        agent.next = 'hangs'
        yield* say('fix it')
        yield* Effect.forkChild(Effect.ignoreCause(firstly))
        yield* app().until(count, (all) => all === 1)
        yield* end(app(), main)
        yield* app().until(reviewers, ([review]) => review?.archived === true)
        yield* app().settled
        const [review] = yield* reviewers
        assert.deepInclude(review, { ...ALL_ARCHIVED, state: { _tag: 'Idle' } })
        if (name !== 'deleted') {
          const line = (yield* app().itemsOf(main)).find(({ content }) => content._tag === 'Reviewed')
          assert.strictEqual(line?.status, 'interrupted')
        }
      }),
    )
  for (const isCrash of [false, true])
    run(
      isCrash ? 'is over after a crash' : 'ends with the app',
      Effect.gen(function* () {
        const { agent, app, count, firstly, lines, main, restart, reviewers, say } = yield* play
        agent.next = 'hangs'
        yield* say('fix it')
        yield* Effect.forkChild(Effect.ignoreCause(firstly))
        yield* app().until(count, (all) => all === 1)
        const [{ id } = assert.fail('no review')] = yield* reviewers
        const asked = (yield* app().itemsOf(id))[0]?.id
        yield* restart((db) => {
          if (!isCrash) return
          db.prepare('UPDATE threads SET archived = 0 WHERE id = ?').run(id)
          const working = JSON.stringify([[id, asked]])
          db.prepare("UPDATE settings SET value = ? WHERE key = 'working'").run(working)
        })
        const [review] = yield* reviewers
        assert.deepInclude(review, { ...ALL_ARCHIVED, state: { _tag: 'Idle' } })
        assert.deepStrictEqual(yield* lines, ['interrupted'])
        assert.strictEqual((yield* app().threads.findThread(main)).state._tag, 'Failed')
      }),
    )
  for (const isCrash of [false, true])
    for (const how of ['a message waits', 'the user wrote before'] as const)
      run(
        `stays with the user after ${isCrash ? 'a crash' : 'a quit'} when ${how}`,
        Effect.gen(function* () {
          const { agent, app, call, count, firstly, restart, reviewers, say, write } = yield* play
          yield* say('fix it')
          if (how === 'the user wrote before') {
            yield* firstly
            yield* app().until(reviewers, ([review]) => review?.archived === true)
            const [{ id } = assert.fail('no review')] = yield* reviewers
            yield* app().threads.sendTurn(id, 'thanks')
            yield* app().until(count, (all) => all === 2)
            yield* app().idle(id)
            yield* app().threads.look([id], true)
            yield* app().threads.look([], true)
            write('two.ts')
          }
          const before = yield* count
          agent.next = 'hangs'
          yield* Effect.forkChild(Effect.ignoreCause(before === 0 ? firstly : call))
          yield* app().until(count, (all) => all > before)
          const [{ id } = assert.fail('no review')] = yield* reviewers
          if (before === 0) yield* app().threads.queueMessage(id, { text: 'thanks', images: [] }, 'afterTurn')
          const asked = (yield* app().itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')?.id
          yield* restart((db) => {
            if (!isCrash) return
            db.prepare('UPDATE threads SET archived = 0, unread = NULL WHERE id = ?').run(id)
            db.prepare("UPDATE settings SET value = ? WHERE key = 'working'").run(JSON.stringify([[id, asked]]))
          })
          const all = yield* reviewers
          assert.deepStrictEqual(
            all.map((it) => [it.id, it.archived, it.unread !== null, it.queue.length, it.state._tag]),
            [[id, false, true, before === 0 ? 1 : 0, 'Failed']],
          )
        }),
      )
  run(
    'tells the agent when a limit stops it, and never goes on',
    Effect.gen(function* () {
      const { agent, app, firstly, lines, reviewers, say } = yield* play
      agent.next = 'limit'
      yield* say('fix it')
      assert.include(yield* firstly, 'there was no review: Codex said “You’ve hit your limit.”')
      yield* app().until(reviewers, ([review]) => review?.archived === true)
      yield* Effect.promise(() => setTimeout(300))
      const [review] = yield* reviewers
      assert.deepInclude(review, { ...ALL_ARCHIVED, queue: [] })
      assert.deepStrictEqual(yield* lines, ['interrupted'])
    }),
  )
  run(
    'tells the agent when the user stops the other one, and leaves a chat that they took up',
    Effect.gen(function* () {
      const { agent, app, call, count, firstly, lines, reviewers, say } = yield* play
      agent.next = 'hangs'
      yield* say('fix it')
      const calling = yield* Effect.forkChild(firstly)
      yield* app().until(count, (all) => all === 1)
      const [first] = yield* reviewers
      yield* app().threads.interrupt((first ?? assert.fail('no review')).id)
      assert.include(yield* Fiber.join(calling), 'the user stopped it')

      const next = yield* Effect.forkChild(call)
      yield* app().until(count, (all) => all === 2)
      const second = (yield* reviewers).find(({ archived }) => !archived) ?? assert.fail('no second')
      yield* app().threads.queueMessage(second.id, { text: 'thanks', images: [] }, 'afterTurn')
      yield* agent.end
      yield* app().until(count, (all) => all === 3)
      // Before that is answered, and without what comes of it.
      assert.match(yield* Fiber.join(next), /\n\nLate\.$/)
      assert.deepStrictEqual(yield* lines, ['interrupted', 'completed'])
      const { end, stopped } = agent
      yield* Effect.promise(() => setTimeout(300))
      assert.strictEqual(agent.stopped, stopped)
      yield* end
      yield* app().idle(second.id)
      yield* Effect.promise(() => setTimeout(300))
      assert.isFalse((yield* app().threads.findThread(second.id)).archived)
    }),
  )
  run(
    'leaves the answer to the user going when its own chat is stopped',
    Effect.gen(function* () {
      const { agent, app, count, firstly, main, reviewers, say } = yield* play
      agent.next = 'hangs'
      yield* say('fix it')
      yield* Effect.forkChild(Effect.ignoreCause(firstly))
      yield* app().until(count, (all) => all === 1)
      const [{ id } = assert.fail('no review')] = yield* reviewers
      yield* app().threads.queueMessage(id, { text: 'thanks', images: [] }, 'afterTurn')
      yield* agent.end
      yield* app().until(count, (all) => all === 2)
      yield* app().threads.interrupt(main)
      yield* Effect.promise(() => setTimeout(300))
      const review = yield* app().threads.findThread(id)
      assert.deepStrictEqual([agent.stopped, review.archived, review.state._tag], [0, false, 'Running'])
    }),
  )
  run(
    'keeps a chat in which a message of the user waits',
    Effect.gen(function* () {
      const { agent, app, count, firstly, main, reviewers, say } = yield* play
      agent.next = 'hangs'
      yield* say('fix it')
      yield* Effect.forkChild(Effect.ignoreCause(firstly))
      yield* app().until(count, (all) => all === 1)
      const [{ id } = assert.fail('no review')] = yield* reviewers
      yield* app().threads.queueMessage(id, { text: 'thanks', images: [] }, 'afterTurn')
      yield* app().threads.interrupt(main)
      yield* app().idle(id)
      yield* Effect.promise(() => setTimeout(300))
      const review = yield* app().threads.findThread(id)
      assert.deepStrictEqual([agent.stopped, review.archived, review.queue.length], [1, false, 1])
    }),
  )
  run(
    'isn’t judged by what the user stopped in its chat before, and leaves that to them',
    Effect.gen(function* () {
      const { agent, app, call, count, firstly, lines, reviewers, say, write } = yield* play
      yield* say('fix it')
      yield* firstly
      yield* app().until(reviewers, ([review]) => review?.archived === true)
      const [{ id } = assert.fail('no review')] = yield* reviewers
      agent.next = 'hangs'
      yield* app().threads.sendTurn(id, 'thanks')
      yield* app().until(count, (all) => all === 2)
      yield* app().threads.interrupt(id)
      yield* app().idle(id)
      agent.next = [said('One point.')]
      write('two.ts')
      assert.include(yield* call, 'One point.')
      assert.deepStrictEqual(yield* lines, ['completed', 'completed'])
      yield* Effect.promise(() => setTimeout(300))
      assert.deepStrictEqual(
        (yield* reviewers).map((it) => [it.id, it.archived]),
        [[id, false]],
      )
    }),
  )
  for (const [what, reply, isRead] of [
    ['an answer that the user hasn’t read', said('It is covered.'), false],
    ['a question to the user', { ...said('The refunds too?'), asks: [ASKS] }, true],
  ] as const)
    run(
      `leaves ${what} as it is, and looks again in another chat`,
      Effect.gen(function* () {
        const { agent, app, call, count, firstly, reviewers, say, write } = yield* play
        yield* say('fix it')
        yield* firstly
        yield* app().until(reviewers, ([review]) => review?.archived === true)
        const [{ id } = assert.fail('no review')] = yield* reviewers
        agent.next = [reply as ItemContent]
        yield* app().threads.sendTurn(id, 'thanks')
        yield* app().until(count, (all) => all === 2)
        yield* app().until(app().threads.findThread(id), ({ unread }) => unread !== null)
        if (isRead) yield* app().threads.look([id], true)
        yield* app().threads.look([], true)
        const before = yield* app().threads.findThread(id)
        agent.next = [said('One point.')]
        write('two.ts')
        assert.include(yield* call, 'One point.')
        const { state, unread } = yield* app().threads.findThread(id)
        assert.deepStrictEqual({ state, unread }, { state: before.state, unread: before.unread })
        assert.strictEqual(askedAt(state) !== null, isRead)
        assert.strictEqual((yield* reviewers).length, 2)
      }),
    )
  run(
    'counts for the account of the reviewer',
    Effect.gen(function* () {
      const { firstly, folder, reviewers, say } = yield* play
      yield* say('fix it')
      yield* firstly
      const [review] = yield* reviewers
      assert.strictEqual(review?.account, 'codex')
      const db = new DatabaseSync(join(folder, '..', 'data.db'), { readOnly: true })
      const uses = db.prepare('SELECT account, threadId, input FROM token_usage').all()
      db.close()
      assert.deepEqual(uses, [{ account: 'codex', threadId: `${review?.id}`, input: 7 }])
    }),
  )
  run(
    'isn’t begun without the user’s yes while nobody is there',
    Effect.gen(function* () {
      const { app, call, count, main, tools } = yield* play
      yield* app().threads.setPermission(main, 'edit')
      yield* app().threads.sendTurn(main, 'fix it', [], 'followUp', undefined, undefined, { worksApart: false })
      yield* app().until(tools, (all) => all === 1)
      assert.include(yield* call, 'the user has to agree first')
      assert.strictEqual(yield* count, 0)
    }),
  )
  run(
    'is Claude’s in a chat with Codex',
    Effect.gen(function* () {
      const { app, awaiting, call, answer, main, reviewers, say } = yield* play
      yield* app().threads.configureThread(main, AccountId.make('codex'), UNSET)
      yield* say('fix it')
      const calling = yield* Effect.forkChild(call)
      yield* awaiting
      const [card] = (yield* app().threads.peek(main))?.approvals ?? []
      assert.deepInclude(card, { detail: 'Your code and your messages here go to Anthropic.' })
      yield* answer('acceptInProject')
      assert.match(yield* Fiber.join(calling), /^Claude’s review /)
      assert.strictEqual((yield* reviewers)[0]?.provider, 'claude')
    }),
  )
  run(
    'needs something that changed',
    Effect.gen(function* () {
      const { call, count, git, say } = yield* play
      git('add', '.')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'one')
      yield* say('fix it')
      assert.include(yield* call, 'nothing has changed')
      assert.strictEqual(yield* count, 0)
    }),
  )
  it.effect(
    'is given up after a quarter of an hour',
    () =>
      Effect.gen(function* () {
        const { agent, app, count, firstly, reviewers, say } = yield* play
        agent.next = 'hangs'
        yield* say('fix it')
        const calling = yield* Effect.forkChild(firstly)
        yield* app().until(count, (all) => all === 1)
        yield* TestClock.adjust('14 minutes')
        assert.strictEqual(agent.stopped, 0)
        yield* TestClock.adjust('2 minutes')
        assert.include(yield* Fiber.join(calling), 'there was no review: it took more than 15 minutes.')
        assert.strictEqual(agent.stopped, 1)
        yield* app().until(reviewers, ([review]) => review?.archived === true)
      }).pipe(Effect.scoped),
    120_000,
  )
})
