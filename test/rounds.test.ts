import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vitest'
import { AccountId, type Approval, askedAt, isResting, type ThreadId, UNSET } from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { listNow } from '../src/shared/oneByOne.ts'
import { askingIn } from '../src/shared/openQuestions.ts'
import { pretendingIn } from './agents.ts'
import { setup, setupWith } from './careSetup.ts'

/** Long enough for what must not come. */
const moment = Effect.promise(() => setTimeout(400))
const START = new Date(2026, 11, 28, 23, 10).getTime()
const HOUR = 3_600_000

type App = Effect.Success<Effect.Success<typeof setup>['launch']>
const rounds = (app: App, id: ThreadId) =>
  Effect.map(app.story(id), (all) => all.filter((it) => it === 'keepGoing').length)
const untilRounds = (app: App, id: ThreadId, count: number) => app.until(rounds(app, id), (all) => all === count)
const isAwake = (app: App) => Effect.map(Stream.runHead(app.threads.isUnderway), Option.getOrThrow)
const isOn = (app: App, id: ThreadId) => Effect.map(app.state, ({ threads }) => threads[id]?.going != null)
/** Sends a message that the switch goes with. */
const begin = Effect.fnUntraced(function* (app: App, text: string, until: number | null = START + 11 * HOUR) {
  const id = yield* app.newThread
  // First, as the pretend agent may fail before the switch is on, and that would be an old failure.
  yield* app.care.KeepGoing({ threadId: id, going: { until } })
  yield* app.threads.sendTurn(id, text)
  return id
})
const test = (name: string, run: (built: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, never>) =>
  it.effect(name, () => Effect.andThen(TestClock.setTime(START), Effect.flatMap(setup, run)), 120_000)

describe('a chat that is kept going', () => {
  test('does one thing after the other, and tells once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo slow, write b.txt, write c.txt')
      yield* app.until(Effect.andThen(TestClock.adjust('100 millis'), rounds(app, id)), (count) => count > 0)
      const story = yield* app.lastly(id, 'Kept going')
      assert.deepStrictEqual(story, [
        'user',
        'keepGoing',
        'keepGoing',
        'keepGoing',
        'Kept going until 23:10, 3 rounds.',
      ])
      yield* app.until(Effect.sync(app.told), (all) => all.length > 0)
      yield* moment
      assert.deepStrictEqual(app.told(), ['Kept going until 23:10, 3 rounds.'])
      assert.isFalse(yield* isOn(app, id))
      const [text = ''] = (yield* app.itemsOf(id)).flatMap(({ content }) =>
        content._tag === 'UserMessage' && content.by ? [content.text] : [],
      )
      assert.match(text, /keep going until .*10:10; it is 23:10 now/)
      yield* app.quit
    }))

  test('gets a failed check and its fixes first', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const { care, projectId } = app
      yield* care.SetCheckCommand({ projectId, command: 'test -f fixes.txt' })
      const id = yield* app.newThread
      yield* care.SetFixing({ threadId: id, on: true })
      yield* app.threads.sendTurn(id, 'todo write a.txt')
      yield* care.KeepGoing({ threadId: id, going: { until: null } })
      const story = yield* app.lastly(id, 'Kept going')
      assert.deepStrictEqual(story.slice(0, 5), ['user', 'check failed', 'check', 'check completed', 'keepGoing'])
      yield* app.quit
    }))

  test('waits for a dev server only once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo serve, write b.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => isResting(state))
      yield* app.until(isAwake(app), (is) => is)
      yield* TestClock.adjust('14 minutes')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      assert.deepStrictEqual(app.told(), [])
      yield* TestClock.adjust('1 minute')
      yield* app.lastly(id, 'Kept going until 23:25, 2 rounds.')
      yield* app.until(isAwake(app), (is) => !is)
      yield* app.quit
    }))

  test('goes on soon after what it waited for has ended', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo serve, write b.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => isResting(state))
      yield* app.threads.stopTask(id, 'server')
      yield* TestClock.adjust('5 seconds')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      yield* TestClock.adjust('10 seconds')
      yield* app.lastly(id, 'Kept going')
      yield* app.quit
    }))

  test('still needs the user while a question is open and the next round waits, and tells it once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo ask aside one, serve, write b.txt')
      const { state } = yield* app.until(app.threads.findThread(id), ({ state }) => isResting(state))
      assert.isNotNull(askedAt(state))
      yield* moment
      assert.deepStrictEqual(app.told(), ['Which database?'])
      assert.isFalse(app.isWithdrawnLast())
      yield* TestClock.adjust('15 minutes')
      yield* app.lastly(id, 'Kept going')
      // The end is news, and the question is still there.
      yield* app.until(Effect.sync(app.told), (all) => all.length === 2)
      assert.isNotNull(askedAt((yield* app.threads.findThread(id)).state))
      yield* app.quit
    }))

  test('goes on past a question at the end of a turn, which is there again when it is over', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const ask = 'say Shall I open the PR?\n<replies>Yes | No</replies>'
      const id = yield* begin(app, `todo ${ask}, slow, write b.txt`)
      const waits = Effect.map(app.threads.findThread(id), ({ state }) => askedAt(state) !== null)
      yield* untilRounds(app, id, 1)
      assert.isFalse(yield* waits)
      yield* TestClock.adjust('1 second')
      yield* app.until(Effect.andThen(TestClock.adjust('100 millis'), app.story(id)), (all) =>
        (all.at(-1) ?? '').startsWith('Kept going'),
      )
      yield* app.until(waits, (is) => is)
      yield* app.until(Effect.sync(app.told), (all) => all.length > 0)
      yield* moment
      // The clock is moved while it waits, so the minute depends on the Mac.
      assert.lengthOf(app.told(), 1)
      assert.match(app.told()[0] ?? '', /^Kept going until 23:\d\d, 3 rounds\.$/)
      yield* app.quit
    }))

  test('tells the question at the end to who only hears of questions', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      yield* app.preferences.set({ notifications: { finished: false, needsYou: true, sound: false } })
      yield* begin(app, 'todo write a.txt, say Nothing left.\n\nShall I open the PR?\n<replies>Yes | No</replies>')
      yield* app.until(Effect.sync(app.told), (all) => all.length > 0)
      yield* moment
      assert.deepStrictEqual(app.told(), ['Shall I open the PR?'])
      yield* app.quit
    }))

  for (const isTouched of [false, true])
    test(`${isTouched ? 'waits with' : 'skips'} what Claude asks first if the user ${isTouched ? 'touched it' : 'has gone'}`, ({
      launch,
    }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const { care, threads } = app
        const id = yield* app.newThread
        yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
        yield* care.KeepGoing({ threadId: id, going: { until: null } })
        yield* threads.queueMessage(id, { text: 'todo ask, ask', images: [], leaves: true }, 'afterTurn')
        const card = Effect.map(
          app.until(threads.peek(id), (chat) => chat?.approvals[0]?._tag === 'Questions'),
          (chat) => chat?.approvals[0] as Extract<Approval, { _tag: 'Questions' }>,
        )
        const first = yield* card
        assert.deepStrictEqual(first.clock, { at: START + 5 * 60_000, does: 'skip' })
        yield* app.until(isAwake(app), (is) => is)
        yield* TestClock.adjust('4 minutes')
        yield* moment
        assert.isTrue(yield* isAwake(app))
        if (isTouched) {
          yield* threads.stay(id, first.id)
          assert.notProperty(yield* card, 'clock')
          yield* TestClock.adjust('10 minutes')
          yield* moment
          assert.strictEqual((yield* card).id, first.id)
          assert.isFalse(yield* isAwake(app))
          assert.strictEqual(yield* rounds(app, id), 0)
        } else {
          yield* TestClock.adjust('1 minute')
          yield* untilRounds(app, id, 1)
          // It asks again in a round, and that waits longer.
          assert.deepStrictEqual((yield* card).clock, { at: START + 15 * 60_000, does: 'goOn' })
          yield* TestClock.adjust('9 minutes')
          yield* moment
          assert.strictEqual(yield* rounds(app, id), 1)
        }
        yield* app.quit
      }))

  /** A chat with Claude that is kept going, and what it asks. */
  const asking = Effect.fnUntraced(function* (app: App, text: string, isKept = true) {
    const { care, threads } = app
    const id = yield* app.newThread
    yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
    if (isKept) yield* care.KeepGoing({ threadId: id, going: { until: null } })
    yield* threads.queueMessage(id, { text, images: [] }, 'afterTurn')
    const card = Effect.map(
      app.until(threads.peek(id), (chat) => chat?.approvals[0]?._tag === 'Questions'),
      (chat) => chat?.approvals[0] as Extract<Approval, { _tag: 'Questions' }>,
    )
    const open = Effect.gen(function* () {
      return askingIn(yield* app.itemsOf(id), yield* threads.findThread(id)).map(({ content }) =>
        content._tag === 'AgentMessage' ? content.wentOn : null,
      )
    })
    return { card, id, open }
  })

  test('has Claude go on after ten minutes without an answer, which can still be given', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const { card, id, open } = yield* asking(app, 'todo ask, wait')
      assert.deepStrictEqual((yield* card).clock, { at: START + 10 * 60_000, does: 'goOn' })
      yield* app.until(Effect.sync(app.told), (all) => all.length === 1)
      yield* TestClock.adjust('9 minutes')
      yield* moment
      assert.isTrue(yield* isAwake(app))
      assert.strictEqual(yield* rounds(app, id), 0)
      yield* TestClock.adjust('1 minute')
      yield* untilRounds(app, id, 1)
      assert.deepStrictEqual(yield* open, [START + 10 * 60_000])
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running' && askedAt(state) !== null)
      yield* moment
      // The user knows it already.
      assert.lengthOf(app.told(), 1)
      assert.isFalse(app.isWithdrawnLast())
      yield* app.quit

      const next = yield* launch
      yield* TestClock.adjust('65 seconds')
      yield* next.until(next.threads.findThread(id), ({ state }) => state._tag === 'Idle' && askedAt(state) !== null)
      yield* next.threads.queueMessage(id, { text: 'Which database?\nSQLite', images: [] }, 'now')
      yield* next.until(
        next.threads.findThread(id),
        ({ state }) => state._tag !== 'Starting' && askedAt(state) === null,
      )
      yield* next.quit
    }))

  test('tells what Claude asked behind a permission once it goes on without an answer', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const { care, threads } = app
      const id = yield* app.newThread
      yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
      yield* care.KeepGoing({ threadId: id, going: { until: null } })
      yield* threads.queueMessage(id, { text: 'ask after 60', images: [] }, 'afterTurn')
      yield* app.until(threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* moment
      const about = { title: 'May I?', detail: '', reason: null }
      yield* Effect.forkChild(threads.askUser(id, about))
      yield* app.until(Effect.sync(app.told), (all) => all.length === 1)
      yield* TestClock.adjust('1 hour')
      yield* app.until(threads.peek(id), (chat) => chat?.approvals.length === 2)
      // It has a card, but that says nothing new.
      assert.lengthOf(app.told(), 1)
      yield* TestClock.adjust('10 minutes')
      yield* untilRounds(app, id, 1)
      yield* moment
      assert.deepStrictEqual(app.told().slice(0, 2), ['May I?', 'Which database?\nWhich parts first?'])
      yield* app.quit
    }))

  test('can leave what Claude decided itself', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const { card, id, open } = yield* asking(app, 'todo ask, wait')
      yield* card
      yield* TestClock.adjust('10 minutes')
      yield* untilRounds(app, id, 1)
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* app.threads.leaveUnanswered(id)
      assert.deepStrictEqual(yield* open, [])
      const { state } = yield* app.threads.findThread(id)
      assert.deepStrictEqual([state._tag, askedAt(state)], ['Running', null])
      yield* app.quit
    }))

  for (const why of ['touched', 'in any other chat', 'switched off'])
    test(`waits with a card that is ${why}`, ({ launch }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const { card, id, open } = yield* asking(app, 'ask', why !== 'in any other chat')
        const first = yield* card
        assert.strictEqual(first.clock !== undefined, why !== 'in any other chat')
        if (why === 'touched') yield* app.threads.stay(id, first.id)
        if (why === 'switched off') yield* app.care.KeepGoing({ threadId: id, going: null })
        yield* TestClock.adjust('1 hour')
        yield* moment
        assert.strictEqual((yield* card).id, first.id)
        assert.isFalse(yield* isAwake(app))
        assert.deepStrictEqual(yield* open, [])
        yield* app.quit
      }))

  test('gives what Claude asks an hour into its work ten minutes, also as the first question', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const { care, threads } = app
      const id = yield* app.newThread
      yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
      yield* care.KeepGoing({ threadId: id, going: { until: null } })
      yield* threads.queueMessage(id, { text: 'ask after 60', images: [], leaves: true }, 'afterTurn')
      yield* app.until(threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* moment
      yield* TestClock.adjust('1 hour')
      const chat = yield* app.until(threads.peek(id), (chat) => chat?.approvals[0]?._tag === 'Questions')
      assert.deepInclude(chat?.approvals[0], { clock: { at: START + HOUR + 10 * 60_000, does: 'goOn' } })
      yield* app.quit
    }))

  for (const when of ['in the queue', 'before it asks', 'at the card'])
    test(`no longer hurries its first questions when it is switched off ${when}`, ({ launch }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const { care, threads } = app
        const id = yield* app.newThread
        const card = app.until(threads.peek(id), (chat) => chat?.approvals[0]?._tag === 'Questions')
        yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
        if (when === 'in the queue') yield* threads.sendTurn(id, 'toil 1')
        const text = when === 'before it asks' ? 'ask after 1' : 'ask'
        yield* threads.queueMessage(id, { text, images: [], leaves: true }, 'afterTurn')
        yield* care.KeepGoing({ threadId: id, going: { until: null } })
        yield* when === 'at the card'
          ? card
          : app.until(threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* moment
        yield* care.KeepGoing({ threadId: id, going: null })
        yield* TestClock.adjust('1 minute')
        assert.notProperty((yield* card)?.approvals[0], 'clock')
        yield* app.quit
      }))

  test('ends after two rounds that change nothing, but not while something runs', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo hello, hello, hello, hello')
      yield* app.lastly(id, 'Kept going until 23:10, 2 rounds. The last two changed nothing.')
      const serving = yield* begin(app, 'todo serve, hello, hello, hello')
      for (const count of [0, 1, 2]) {
        yield* untilRounds(app, serving, count)
        yield* app.until(app.threads.findThread(serving), ({ state }) => isResting(state))
        yield* TestClock.adjust('15 minutes')
      }
      yield* untilRounds(app, serving, 3)
      yield* app.quit
    }))

  test('starts nothing after its time', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo wait, write b.txt', START + HOUR)
      yield* TestClock.adjust('2 hours')
      yield* moment
      assert.isTrue(yield* isOn(app, id))
      yield* app.threads.queueMessage(id, { text: 'hello', images: [] }, 'now')
      yield* app.lastly(id, 'Kept going until 01:10, 0 rounds.')
      // Also when it is over during a wait.
      const waiting = yield* begin(app, 'todo busy, write b.txt', START + 2 * HOUR + 60_000)
      yield* app.until(app.state, ({ threads }) => threads[waiting]?.going?.goesOnBy != null)
      yield* TestClock.adjust('2 minutes')
      yield* app.lastly(waiting, 'Kept going until')
      assert.strictEqual(yield* rounds(app, waiting), 0)
      yield* app.quit
    }))

  test('ends for good with Stop, also when the app is quit at once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo write a.txt, wait, write c.txt')
      yield* untilRounds(app, id, 1)
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* app.threads.interrupt(id)
      yield* app.until(isOn(app, id), (is) => !is)
      yield* app.quit
      const next = yield* launch
      yield* TestClock.adjust('5 minutes')
      yield* moment
      assert.strictEqual(yield* rounds(next, id), 1)
      yield* next.quit
    }))

  test('goes on a minute after a restart that cut it off', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo wait, write b.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* app.quit
      const next = yield* launch
      yield* TestClock.adjust('50 seconds')
      yield* moment
      assert.strictEqual(yield* rounds(next, id), 0)
      yield* TestClock.adjust('15 seconds')
      yield* next.lastly(id, 'Kept going until 23:11, 2 rounds.')
      yield* next.quit
    }))

  test('tries again after trouble with the service, which it tells once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo busy, offline, busy, write b.txt')
      for (const [at, minutes] of [5, 10, 20].entries()) {
        yield* untilRounds(app, id, at)
        yield* app.until(app.state, ({ threads }) => threads[id]?.going?.goesOnBy != null)
        yield* TestClock.adjust(`${minutes - 1} minutes`)
        yield* moment
        assert.strictEqual(yield* rounds(app, id), at)
        assert.deepStrictEqual(app.told(), ['API Error: 529 Overloaded.'])
        yield* TestClock.adjust('1 minute')
      }
      yield* app.lastly(id, 'Kept going until 23:45, 2 rounds.')
      yield* app.until(Effect.sync(app.told), (all) => all.length === 2)
      yield* app.quit
    }))

  /** What was asked for after the list began, and how far that is. */
  const lines = Effect.fnUntraced(function* (app: App, id: ThreadId) {
    const { queue } = yield* app.threads.findThread(id)
    const items = yield* app.itemsOf(id)
    const texts = items.flatMap(({ content }) =>
      content._tag === 'UserMessage' ? [content.text.startsWith('The app sends') ? 'round' : content.text] : [],
    )
    return { texts, marks: listNow(items, queue, false)?.begun.map(({ mark }) => mark) }
  })
  for (const [text, asked] of [
    ['- busy\n- write b.txt', ['busy', GO_ON.text, 'write b.txt', 'round']],
    ['- write b.txt\n- busy', ['write b.txt', 'busy', GO_ON.text, 'round']],
  ] as const)
    test(`goes on with the line of a list that failed before anything else: ${asked[0]}`, ({ launch }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const id = yield* app.newThread
        yield* app.care.KeepGoing({ threadId: id, going: { until: null } })
        yield* app.threads.sendLines(id, { text, images: [] })
        yield* app.until(app.state, ({ threads }) => threads[id]?.going?.goesOnBy != null)
        yield* TestClock.adjust('5 minutes')
        yield* app.lastly(id, 'Kept going until')
        assert.deepStrictEqual(yield* lines(app, id), { texts: [...asked], marks: ['done', 'done'] })
        yield* app.quit
      }))
  for (const [status, next] of [
    ['interrupted', GO_ON.text],
    ['failed', 'write a.txt'],
  ] as const)
    test(`goes on with the line of a list that a quit cut off, or sends one that got lost: ${status}`, ({
      folder,
      launch,
    }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const id = yield* app.newThread
        yield* app.care.KeepGoing({ threadId: id, going: { until: null } })
        yield* app.threads.sendLines(id, { text: '- wait\n- write b.txt', images: [] })
        yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* app.quit
        if (status === 'failed') {
          const db = new DatabaseSync(join(folder, '..', 'data.db'))
          db.exec(`UPDATE items SET json = json_set(json, '$.status', 'failed', '$.content.text', 'write a.txt')
            WHERE json ->> '$.content.text' = 'wait'`)
          db.close()
        }
        const again = yield* launch
        // In steps, as nobody can tell when it begins to wait.
        const story = Effect.andThen(TestClock.adjust('5 seconds'), again.story(id))
        yield* again.until(story, (all) => all.at(-1)?.includes('Kept going until') === true)
        assert.deepStrictEqual(yield* lines(again, id), {
          texts: [status === 'failed' ? 'write a.txt' : 'wait', next, 'write b.txt', 'round'],
          marks: ['done', 'done'],
        })
        yield* again.quit
      }))

  test('is at work until it tries again after trouble, but not until a limit is over', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const waits = (id: ThreadId) => app.until(app.state, ({ threads }) => threads[id]?.going?.goesOnBy != null)
      const id = yield* begin(app, 'todo busy, offline, write b.txt')
      for (const [at, minutes] of [5, 10].entries()) {
        yield* untilRounds(app, id, at)
        yield* waits(id)
        yield* TestClock.adjust(`${minutes} minutes`)
      }
      yield* app.lastly(id, 'Kept going until')
      yield* app.until(Effect.sync(app.works), (all) => all.length > 2)
      // Not even for a moment in between, or the app would quit once it is done.
      assert.deepStrictEqual(app.works(), [false, true, false])

      const off = yield* begin(app, 'todo busy, write c.txt')
      yield* waits(off)
      yield* moment
      assert.isTrue(app.works().at(-1))
      yield* app.care.KeepGoing({ threadId: off, going: null })
      yield* app.until(Effect.sync(app.works), (all) => all.length === 5)

      const limited = yield* begin(app, 'todo limit 2026-12-29T01:10, write d.txt')
      yield* waits(limited)
      yield* app.until(Effect.sync(app.works), (all) => all.length === 7)
      const ended = yield* begin(app, 'todo expired, write e.txt')
      yield* app.lastly(ended, 'An error ended it.')
      yield* app.until(Effect.sync(app.works), (all) => all.length === 9)
      assert.isFalse(app.works().at(-1))
      yield* app.quit
    }))

  test('goes on when a limit is over, without the setting for that', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const resetsAt = '2026-12-29T01:10'
      const id = yield* begin(app, `todo limit ${resetsAt}, write b.txt`)
      yield* app.until(app.state, ({ threads }) => threads[id]?.going?.goesOnBy === START + 2 * HOUR + 60_000)
      yield* TestClock.adjust('2 hours')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      yield* TestClock.adjust('2 minutes')
      yield* app.lastly(id, 'Kept going until')
      const late = yield* begin(app, 'todo limit 2026-12-30T01:10')
      yield* app.lastly(late, '0 rounds. The plan limit lasts too long.')
      yield* app.quit
    }))

  test('goes on at once when its limit turns out to be over early', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo limit 2026-12-29T01:10, write b.txt')
      yield* app.until(app.state, ({ threads }) => threads[id]?.going?.goesOnBy != null)
      yield* TestClock.adjust('10 minutes')
      yield* app.threads.usage(AccountId.make('claude'))
      yield* TestClock.adjust('10 seconds')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      const home = mkdtempSync(join(tmpdir(), 'home-'))
      writeFileSync(join(home, 'plan-reset'), '')
      vi.stubEnv('HOME', home)
      yield* app.threads.usage(AccountId.make('claude')).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.unstubAllEnvs()
            rmSync(home, { recursive: true })
          }),
        ),
      )
      yield* app.until(Effect.andThen(TestClock.adjust('1 second'), rounds(app, id)), (count) => count > 0)
      yield* app.lastly(id, 'Kept going until 23:20')
      yield* app.quit
    }))

  test('ends with any other error, and tells that once', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo expired, write b.txt')
      yield* app.lastly(id, '0 rounds. An error ended it.')
      yield* moment
      assert.lengthOf(app.told(), 1)
      assert.isFalse(yield* isOn(app, id))
      yield* app.quit
    }))

  for (const question of ['say Shall I open the PR?\n<replies>Yes | No</replies>', 'ask aside one'])
    test(`ends with an error also after an open question: ${question.split('\n', 1)[0]}`, ({ launch }) =>
      Effect.gen(function* () {
        const app = yield* launch
        const id = yield* begin(app, `todo ${question}, crash, write b.txt`)
        yield* app.until(app.story(id), (all) => (all.at(-1) ?? '').startsWith('Kept going'))
        assert.include((yield* app.story(id)).at(-1), '0 rounds. An error ended it.')
        assert.strictEqual(yield* rounds(app, id), 1)
        assert.isNotNull(askedAt((yield* app.threads.findThread(id)).state))
        yield* app.quit
      }))

  test('starts at once after an old failure, unless its limit is still ahead', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      for (const trouble of ['expired', 'busy', 'limit', 'limit 2026-12-28T22:10']) {
        const id = yield* app.newThread
        yield* app.threads.sendTurn(id, trouble)
        yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Failed')
        yield* app.care.KeepGoing({ threadId: id, going: { until: null } })
        yield* app.lastly(id, 'Kept going until 23:10, 1 round.')
      }
      const limited = yield* app.newThread
      yield* app.threads.sendTurn(limited, 'limit 2026-12-29T01:10')
      yield* app.until(app.threads.findThread(limited), ({ state }) => state._tag === 'Failed')
      yield* app.care.KeepGoing({ threadId: limited, going: { until: null } })
      assert.strictEqual((yield* app.state).threads[limited]?.going?.goesOnBy, START + 2 * HOUR + 60_000)
      assert.strictEqual(yield* rounds(app, limited), 0)
      yield* app.quit
    }))

  test('lets a plan wait for the user', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* app.newThread
      yield* app.threads.setPlanning(id, true)
      yield* app.threads.sendTurn(id, 'hello')
      yield* app.care.KeepGoing({ threadId: id, going: { until: null } })
      yield* app.idle(id)
      yield* TestClock.adjust('1 minute')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      assert.lengthOf(app.told(), 1)
      yield* app.threads.setPlanning(id, false)
      yield* app.threads.sendTurn(id, 'Go ahead')
      yield* untilRounds(app, id, 1)
      yield* app.quit
    }))

  test('no longer waits once the user wants a plan first', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo serve, write b.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => isResting(state))
      yield* app.threads.setPlanning(id, true)
      yield* TestClock.adjust('5 seconds')
      yield* app.until(isAwake(app), (is) => !is)
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Idle' && !state.checking)
      yield* app.until(Effect.sync(app.told), (all) => all.length === 1)
      yield* app.threads.setPlanning(id, false)
      yield* TestClock.adjust('20 minutes')
      yield* moment
      assert.strictEqual(yield* rounds(app, id), 0)
      yield* app.threads.setPlanning(id, true)
      yield* app.quit
      // Nor does a restart make it wait.
      const next = yield* launch
      yield* TestClock.adjust('5 seconds')
      yield* next.until(isAwake(next), (is) => !is)
      yield* next.threads.setPlanning(id, false)
      yield* TestClock.adjust('5 minutes')
      yield* moment
      assert.strictEqual(yield* rounds(next, id), 0)
      assert.isTrue(yield* isOn(next, id))
      yield* next.quit
    }))

  test('is no longer once it is switched off or put away', ({ launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const off = yield* begin(app, 'todo serve, write b.txt')
      const away = yield* begin(app, 'serve')
      for (const id of [off, away]) yield* app.until(app.threads.findThread(id), ({ state }) => isResting(state))
      yield* app.care.KeepGoing({ threadId: off, going: null })
      yield* app.until(Effect.sync(app.told), (all) => all.length > 0)
      yield* app.threads.archive(away, true)
      yield* app.until(isOn(app, away), (is) => !is)
      yield* app.until(isAwake(app), (is) => !is)
      yield* TestClock.adjust('20 minutes')
      yield* moment
      for (const id of [off, away]) assert.strictEqual(yield* rounds(app, id), 0)
      yield* app.quit
    }))

  test('takes a later time, and starts at once where the agent is idle', ({ folder, launch }) =>
    Effect.gen(function* () {
      const app = yield* launch
      const id = yield* begin(app, 'todo wait, write b.txt', START + HOUR)
      yield* app.care.KeepGoing({ threadId: id, going: { until: START + 3 * HOUR } })
      yield* app.care.KeepGoing({ threadId: id, going: { until: null } })
      assert.strictEqual((yield* app.state).threads[id]?.going?.until, START + 3 * HOUR)
      const idle = yield* app.newThread
      yield* app.threads.sendTurn(idle, 'hello')
      yield* app.idle(idle)
      writeFileSync(join(folder, 'other.txt'), 'x')
      yield* app.care.KeepGoing({ threadId: idle, going: { until: null } })
      yield* untilRounds(app, idle, 1)
      yield* app.quit
    }))
})

describe('a chat that is kept going late in the week', () => {
  const week = { percent: 0, resetsAt: 0 }
  const inWeek = (name: string, run: (app: App) => Effect.Effect<void, unknown, never>) =>
    it.effect(
      name,
      () =>
        Effect.gen(function* () {
          Object.assign(week, { percent: 80, resetsAt: START + 50 * HOUR })
          yield* TestClock.setTime(START)
          const { launch } = yield* setupWith(pretendingIn(week))
          const app = yield* launch
          yield* run(app)
          yield* app.quit
        }),
      120_000,
    )
  const texts = (app: App, id: ThreadId) =>
    Effect.map(app.itemsOf(id), (all) =>
      all.flatMap(({ content }) =>
        content._tag === 'UserMessage' && content.by === 'keepGoing' ? [content.text] : [],
      ),
    )

  inWeek('gets one last round above 90%, and what is queued goes', (app) =>
    Effect.gen(function* () {
      const id = yield* begin(app, 'todo wait, write b.txt, wait')
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* moment
      week.percent = 90
      yield* app.threads.queueMessage(id, { text: 'hello', images: [] }, 'now')
      yield* untilRounds(app, id, 2)
      week.percent = 91
      yield* app.threads.queueMessage(id, { text: 'wait', images: [] }, 'now')
      yield* app.threads.queueMessage(id, { text: 'hello', images: [] }, 'afterTurn')
      yield* moment
      yield* app.threads.queueMessage(id, { text: 'hello', images: [] }, 'now')
      const story = yield* app.lastly(id, 'Kept going')
      assert.deepStrictEqual(story.slice(-2), [
        'keepGoing',
        'Kept going until 23:10, 3 rounds. 91% of the week is used.',
      ])
      const [first, second, last, ...others] = yield* texts(app, id)
      assert.deepStrictEqual(others, [])
      for (const text of [first, second]) assert.include(text, 'keep going until')
      assert.include(last, '91% of the week is used and the rest is for the user, so this is the last round.')
      yield* app.until(Effect.sync(app.told), (all) => all.length === 1)
    }),
  )
  inWeek('goes on when the week starts anew within 12 hours, or little was left from the start', (app) =>
    Effect.gen(function* () {
      const id = yield* begin(app, 'todo wait, write b.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* moment
      Object.assign(week, { percent: 91, resetsAt: START + 11 * HOUR })
      yield* app.threads.queueMessage(id, { text: 'hello', images: [] }, 'now')
      yield* app.lastly(id, 'Kept going until 23:10, 2 rounds.')
      Object.assign(week, { percent: 91, resetsAt: START + 50 * HOUR })
      for (const text of ['todo slow, write d.txt, write e.txt', 'todo hello, write f.txt, write g.txt']) {
        const late = yield* begin(app, text)
        yield* app.until(Effect.andThen(TestClock.adjust('100 millis'), app.story(late)), (all) =>
          (all.at(-1) ?? '').startsWith('Kept going'),
        )
        assert.include((yield* app.story(late)).at(-1), '3 rounds.')
        assert.notInclude((yield* texts(app, late)).join(), 'last round')
      }
    }),
  )
})
