import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Drivers, type ProviderDriver } from '../src/backend/Driver.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { AccountId, ItemId, type ThreadId, UNSET } from '../src/shared/domain.ts'
import { isCleared } from '../src/shared/transcript.ts'
import { pretending, pretendingIn } from './agents.ts'
import { setupWith } from './careSetup.ts'
import { remembering } from './conversations.ts'
import { otherRepo } from './otherRepo.ts'

/** Long enough for what must not come. */
const moment = Effect.promise(() => setTimeout(300))
const START = new Date(2026, 11, 28, 18, 0).getTime()
type Built = Effect.Success<ReturnType<typeof setupWith>>

const test = (name: string, run: (built: Built) => Effect.Effect<void, unknown, never>, agents = plan(40)) =>
  it.effect(name, () => Effect.andThen(TestClock.setTime(START), Effect.flatMap(setupWith(agents), run)), 60_000)
const plan = (percent: number) => pretendingIn({ percent, resetsAt: null })

/** A chat with 200,000 tokens whose last turn has just ended. */
const longChat = Effect.fnUntraced(function* ({ folder, launch }: Built, on = true, turns = 5) {
  const app = yield* launch
  yield* app.preferences.set({ shortening: { on } })
  const id = yield* app.newThread
  yield* app.threads.configureThread(id, AccountId.make('claude'), UNSET)
  const send = Effect.fnUntraced(function* (text: string) {
    yield* app.threads.sendTurn(id, text)
    yield* app.until(app.itemsOf(id), (all) => JSON.stringify(all.at(-1)).includes(text))
    yield* app.idle(id)
  })
  for (let turn = 1; turn <= turns; turn++) yield* send(`turn ${turn}`)
  const row = (of: ThreadId = id) =>
    Effect.sync(() => {
      const db = new DatabaseSync(join(folder, '..', 'data.db'), { readOnly: true })
      const found = db.prepare('SELECT providerThreadId AS agent, short, wholes FROM threads WHERE id = ?').get(of)
      db.close()
      return found as { readonly agent: string | null; readonly short: string | null; readonly wholes: string }
    })
  const pass = (minutes: number) => Effect.andThen(TestClock.adjust(`${minutes} minutes`), moment)
  return { ...app, id, pass, row, send }
})

describe('a long chat of Claude', () => {
  test('goes on with its whole conversation for an hour, and after that from a summary', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* app.pass(49)
      assert.isNull((yield* app.row()).short)
      yield* app.pass(3)
      yield* app.until(app.row(), ({ short }) => short !== null)
      yield* app.pass(3)
      yield* app.send('55 minutes later')
      assert.deepInclude(yield* app.row(), { agent: 'fake-thread', short: null, wholes: '[]' })

      for (let turn = 1; turn <= 5; turn++) yield* app.send(`turn ${turn}`)
      yield* app.pass(52)
      yield* app.until(app.row(), ({ short }) => short !== null)
      yield* app.pass(13)
      yield* app.send('65 minutes later')
      const { agent, short } = yield* app.row()
      assert.deepStrictEqual([agent, short], ['copy of fake-thread', null])
      const items = yield* app.itemsOf(app.id)
      const line = items.find(({ content }) => content._tag === 'Notice' && content.text.startsWith('Goes on'))
      assert.deepInclude(line?.content, { text: 'Goes on from a summary, 240k → 21k tokens.' })
      assert.property(line?.content, 'summary')
      assert.deepStrictEqual((yield* app.threads.findThread(app.id)).wholes, [
        { item: line?.id ?? ItemId.make('none'), account: AccountId.make('claude') },
      ])
      yield* app.quit
    }))

  test('takes its whole conversation back, which hears what was said since, also after a restart', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* app.pass(51)
      yield* app.until(app.row(), ({ short }) => short !== null)
      yield* app.quit
      yield* TestClock.adjust('12 hours')
      const next = yield* built.launch
      const { id } = app
      const send = Effect.fnUntraced(function* (text: string) {
        yield* next.threads.sendTurn(id, text)
        yield* next.until(next.itemsOf(id), (all) => JSON.stringify(all.at(-1)).includes(text))
        yield* next.idle(id)
      })
      yield* send('the morning after')
      assert.strictEqual((yield* app.row()).agent, 'copy of fake-thread')
      const [whole] = (yield* next.threads.findThread(id)).wholes ?? []
      assert.isDefined(whole)
      if (!whole) return
      yield* next.threads.takeWhole(id, whole.item)
      const { context, wholes } = yield* next.threads.findThread(id)
      assert.deepStrictEqual([context?.used, wholes], [200_000, []])
      yield* send('do you remember')
      assert.strictEqual((yield* app.row()).agent, 'fake-thread')
      const reply = JSON.stringify((yield* next.itemsOf(id)).at(-1))
      assert.include(reply, 'You went on with this chat from a summary of it')
      assert.include(reply, 'the morning after')
      assert.notInclude(reply, 'turn 5')
      assert.strictEqual((yield* Effect.flip(next.threads.takeWhole(id, whole.item)))._tag, 'Rejected')
      yield* next.quit
    }))

  /** Goes on from a summary in the next message. */
  const goOnShort = Effect.fnUntraced(function* (app: Effect.Success<ReturnType<typeof longChat>>, text: string) {
    yield* app.pass(51)
    yield* app.until(app.row(), ({ short }) => short !== null)
    yield* app.pass(13)
    yield* app.send(text)
    return (yield* app.threads.findThread(app.id)).wholes ?? []
  })

  test('takes back what it had before the first of two summaries, and then has no way to the second', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* goOnShort(app, 'the first morning')
      for (let turn = 1; turn <= 5; turn++) yield* app.send(`more ${turn}`)
      const [first, second] = yield* goOnShort(app, 'the second morning')
      assert.isDefined(second)
      if (!first || !second) return
      yield* app.threads.takeWhole(app.id, first.item)
      assert.deepStrictEqual((yield* app.threads.findThread(app.id)).wholes, [])
      yield* app.send('do you remember')
      assert.deepInclude(yield* app.row(), { agent: 'fake-thread', wholes: '[]' })
      yield* app.quit
    }))

  test('can take back the one before the second summary, and then still the one before the first', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* goOnShort(app, 'the first morning')
      for (let turn = 1; turn <= 5; turn++) yield* app.send(`more ${turn}`)
      const [first, second] = yield* goOnShort(app, 'the second morning')
      assert.isDefined(second)
      if (!first || !second) return
      yield* app.threads.takeWhole(app.id, second.item)
      assert.deepStrictEqual((yield* app.threads.findThread(app.id)).wholes, [first])
      yield* app.quit
    }))

  test('has no way back to what it had before the user cleared it', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      const [whole] = yield* goOnShort(app, 'an hour later')
      assert.isDefined(whole)
      if (!whole) return
      yield* app.threads.sendTurn(app.id, '/clear')
      yield* app.until(app.itemsOf(app.id), (all) => all.some(isCleared))
      yield* app.idle(app.id)
      assert.deepStrictEqual((yield* app.threads.findThread(app.id)).wholes, [])
      assert.strictEqual((yield* Effect.flip(app.threads.takeWhole(app.id, whole.item)))._tag, 'Rejected')
      assert.strictEqual((yield* app.row()).wholes, '[]')
      yield* app.quit
    }))

  for (const [name, on, turns, agents] of [
    ['with the setting off', false, 5, plan(40)],
    ['that is not that long', true, 4, plan(40)],
    ['with less than a tenth of the plan left', true, 5, plan(91)],
    ['without a plan', true, 5, unplanned()],
  ] as const)
    test(
      `has no copy ${name}`,
      (built) =>
        Effect.gen(function* () {
          const app = yield* longChat(built, on, turns)
          yield* app.pass(52)
          assert.isNull((yield* app.row()).short)
          yield* app.quit
        }),
      agents,
    )

  test('has no copy while something runs in it', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* app.threads.sendTurn(app.id, 'serve')
      yield* app.until(app.threads.findThread(app.id), ({ background }) => background.length > 0)
      yield* app.idle(app.id)
      yield* app.pass(52)
      assert.isNull((yield* app.row()).short)
      yield* app.quit
    }))

  for (const isBefore of [true, false])
    it.effect(
      `hears that the chat went to another project ${isBefore ? 'before' : 'after'} it goes on from the summary`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(START)
          const agents = remembering()
          const built = yield* setupWith(agents.agents)
          const other = yield* otherRepo(built.folder)
          const app = yield* longChat(built)
          agents.note(built.folder, 'taxes.md')
          yield* app.send(`go ${other}`)
          const go = app.threads.answerMove(app.id, 'go')
          const [whole] = yield* Effect.gen(function* () {
            yield* app.pass(51)
            yield* app.until(app.row(), ({ short }) => short !== null)
            if (isBefore) yield* go
            yield* app.pass(13)
            yield* app.send('an hour later')
            return (yield* app.threads.findThread(app.id)).wholes ?? []
          })
          const isIn = Effect.map(app.row(), ({ agent }) => agents.placeOf(agent))
          if (isBefore) assert.strictEqual(yield* isIn, other)
          else yield* go
          assert.isDefined(whole)
          if (!whole) return
          yield* app.threads.takeWhole(app.id, whole.item)
          yield* app.send('do you remember')
          assert.strictEqual(yield* isIn, other)
          yield* app.quit
        }),
      60_000,
    )

  it.effect(
    'has no copy that could never be used, as its agent has yet to hear something',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START)
        const agents = remembering()
        const app = yield* longChat(yield* setupWith(agents.agents))
        const [whole] = yield* goOnShort(app, 'an hour later')
        assert.isDefined(whole)
        if (!whole) return
        yield* app.threads.takeWhole(app.id, whole.item)
        const { size } = agents.all
        yield* app.pass(51)
        yield* app.pass(1)
        assert.deepStrictEqual([agents.all.size, (yield* app.row()).short], [size, null])
        yield* app.quit
      }),
    60_000,
  )

  it.effect(
    'deletes the copy when another agent forgets all of it first',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START)
        const agents = remembering()
        const app = yield* longChat(yield* setupWith(agents.agents))
        yield* app.pass(51)
        yield* app.until(app.row(), ({ short }) => short !== null)
        yield* app.threads.configureThread(app.id, AccountId.make('codex'), UNSET)
        yield* app.threads.sendTurn(app.id, '/clear')
        yield* app.until(app.itemsOf(app.id), (all) => all.some(isCleared))
        yield* app.settled
        assert.deepStrictEqual([[...agents.deleted], agents.wrong], [['copy 2'], []])
        yield* app.quit
      }),
    60_000,
  )

  it.effect(
    'deletes the copy, and never the whole, when it is not needed or did not come about',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START)
        const [asked, forgotten]: [Array<string>, Array<string>] = [[], []]
        const count = (of: ReadonlyArray<string>, is: number) =>
          app.until(
            Effect.sync(() => of.length),
            (length) => length === is,
          )
        const built = yield* setupWith((dir) => forgetting(dir, asked, forgotten))
        const app = yield* longChat(built)
        yield* TestClock.adjust('51 minutes')
        yield* count(asked, 1)
        yield* app.send('while it is made')
        yield* count(forgotten, 1)
        for (let turn = 2; turn <= 5; turn++) yield* app.send(`turn ${turn}`)
        yield* app.pass(51)
        yield* app.until(app.row(), ({ short }) => short !== null)
        yield* app.send('within the hour')
        yield* count(forgotten, 2)
        assert.deepInclude(yield* app.row(), { agent: 'fake-thread', short: null, wholes: '[]' })
        assert.deepStrictEqual(forgotten, ['copy of fake-thread', 'copy of fake-thread'])
        yield* app.quit
      }),
    60_000,
  )

  test('loses all of it with its account', (built) =>
    Effect.gen(function* () {
      const app = yield* longChat(built)
      yield* app.pass(51)
      yield* app.until(app.row(), ({ short }) => short !== null)
      yield* app.pass(13)
      yield* app.send('an hour later')
      assert.notStrictEqual((yield* app.row()).wholes, '[]')
      yield* app.store.disown(AccountId.make('claude'))
      assert.deepInclude(yield* app.row(), { agent: null, short: null, wholes: '[]' })
      yield* app.quit
    }))
})

/** Notes what is deleted. The first copy is never done. */
function forgetting(dir: string, asked: Array<string>, forgotten: Array<string>) {
  return pretending(
    dir,
    Layer.effect(
      Drivers,
      Effect.map(Drivers, (all) => {
        const usage = () =>
          Effect.succeed({ limits: [{ period: 'Week', model: null, percent: 9, resetsAt: null }], allowed: true })
        const forget = (id: string) => Effect.sync(() => void forgotten.push(id))
        const start: ProviderDriver['start'] = (config) =>
          Effect.map(all.claude.start(config), (session) => {
            const isFirst = config.isFromElsewhere && asked.length === 0
            return isFirst ? { ...session, sendTurn: (text) => Effect.sync(() => void asked.push(text)) } : session
          })
        return { ...all, claude: { ...all.claude, usage, forget, start } }
      }),
    ).pipe(Layer.provide(fakeDriver.layer)),
  )
}

/** With an API key: nobody tells of a limit. */
function unplanned() {
  return (dir: string) =>
    pretending(
      dir,
      Layer.effect(
        Drivers,
        Effect.map(Drivers, (all) => {
          const usage = () => Effect.succeed({ limits: [], allowed: true })
          return { ...all, claude: { ...all.claude, usage } }
        }),
      ).pipe(Layer.provide(fakeDriver.layer)),
    )
}
