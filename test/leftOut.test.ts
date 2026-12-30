import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { linesIn } from '../src/backend/care/leftOut.ts'
import type { ThreadId } from '../src/shared/domain.ts'
import { setup } from './careSetup.ts'

/** Long enough for what must not come. */
const moment = Effect.promise(() => setTimeout(400))
const START = new Date(2026, 11, 28, 23, 10).getTime()
type Built = Effect.Success<typeof setup>
type App = Effect.Success<Built['launch']>
const linesOf = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) =>
    all.flatMap(({ content }) => (content._tag === 'LeftOut' ? [content.lines] : [])),
  )
const LINES = ['Rows without a date get today’s.', 'The export is still off.']
const test = (name: string, run: (built: Built) => Effect.Effect<void, unknown, never>) =>
  it.effect(name, () => Effect.andThen(TestClock.setTime(START), Effect.flatMap(setup, run)), 120_000)
/** Sends a message that takes a while, and goes to its end. */
const work = Effect.fnUntraced(function* (app: App, id: ThreadId, text: string, minutes: number) {
  yield* app.threads.sendTurn(id, text)
  yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
  yield* moment
  yield* TestClock.adjust(`${minutes} minutes`)
  yield* app.until(app.threads.findThread(id), ({ state }) => state._tag !== 'Running')
})
const answer = ({ folder }: Built, text = `1. ${LINES[0]}\n2. ${LINES[1]}`) =>
  writeFileSync(join(folder, 'left-out.txt'), text)

describe('what a reply left out', () => {
  test('is asked once after an hour of work, brings no news, and is told with the next message', (built) =>
    Effect.gen(function* () {
      answer(built)
      const app = yield* built.launch
      const id = yield* app.newThread
      yield* work(app, id, 'toil 61 a.txt', 61)
      yield* app.until(linesOf(app, id), (all) => all.length > 0)
      yield* app.settled
      assert.deepStrictEqual(yield* linesOf(app, id), [LINES])
      assert.deepStrictEqual(app.told(), ['Worked for 61 minutes.'])
      yield* app.quit

      const again = yield* built.launch
      assert.deepStrictEqual(yield* linesOf(again, id), [LINES])
      yield* again.threads.sendTurn(id, 'say it')
      yield* again.idle(id)
      const said = Effect.map(again.itemsOf(id), (all) => JSON.stringify(all.at(-1)))
      yield* again.until(said, (text) => text.includes('say it') || text.includes('left_out'))
      assert.include(yield* said, `2. ${LINES[1]}`)
      yield* again.threads.sendTurn(id, 'more')
      yield* again.until(said, (text) => text.includes('more'))
      assert.notInclude(yield* said, 'left_out')
      yield* again.quit
    }))

  for (const [why, text, minutes] of [
    ['a shorter run', 'toil 59 a.txt', 59],
    ['one that changed nothing', 'toil 61', 61],
    ['one with a command left', 'toil 61 a.txt serving', 61],
    ['one that a limit ended', 'toil 61 a.txt limit', 61],
    ['one that says that nothing is left', 'toil 61 a.txt done', 61],
  ] as const)
    test(`is not asked after ${why}`, (built) =>
      Effect.gen(function* () {
        answer(built)
        const app = yield* built.launch
        const id = yield* app.newThread
        yield* work(app, id, text, minutes)
        yield* app.settled
        assert.deepStrictEqual(yield* linesOf(app, id), [])
        yield* app.quit
      }))

  test('is not asked after Stop', (built) =>
    Effect.gen(function* () {
      answer(built)
      const app = yield* built.launch
      const id = yield* app.newThread
      yield* app.threads.sendTurn(id, 'toil 90 a.txt')
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* moment
      yield* TestClock.adjust('61 minutes')
      yield* app.threads.interrupt(id)
      yield* app.idle(id)
      yield* app.settled
      assert.deepStrictEqual(yield* linesOf(app, id), [])
      yield* app.quit
    }))

  test('gives way to a message', (built) =>
    Effect.gen(function* () {
      answer(built, `later\n1. ${LINES[0]}`)
      const app = yield* built.launch
      const id = yield* app.newThread
      yield* work(app, id, 'toil 61 a.txt', 61)
      yield* moment
      yield* app.threads.sendTurn(id, 'say it')
      yield* app.idle(id)
      yield* TestClock.adjust('1 minute')
      yield* app.settled
      assert.deepStrictEqual(yield* linesOf(app, id), [])
      yield* app.quit
    }))

  it('can be asked of Claude, by what the SDK has but not in its types', () => {
    const sdk = readFileSync(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8')
    for (const method of ['askSideQuestion', 'cancelAsyncMessage', 'getTaskOutput']) assert.include(sdk, `${method}(`)
  })

  it('is at most three lines', () => {
    assert.deepStrictEqual(linesIn('Nothing.'), [])
    assert.deepStrictEqual(linesIn(' “Nothing.” '), [])
    assert.deepStrictEqual(linesIn('1. a\n\n2) b\n- c\n4. d'), ['a', 'b', 'c'])
    assert.deepStrictEqual(linesIn('Three things:\n1. a\n   goes on\n2. b'), ['a goes on', 'b'])
    assert.deepStrictEqual(linesIn('1. a\n\n   goes on\n2. b\n\nThat is all.'), ['a goes on', 'b'])
    assert.deepStrictEqual(linesIn('The export is off.'), ['The export is off.'])
    assert.deepStrictEqual(linesIn('a.\nb.\n\nc.\nd.'), ['a.', 'b.', 'c.'])
    assert.deepStrictEqual(linesIn('Nothing. Everything is in the reply.'), [])
    assert.deepStrictEqual(linesIn('Nothing else.'), [])
    assert.deepStrictEqual(linesIn('1. Nothing.'), [])
    assert.deepStrictEqual(linesIn('Nothing was tested.'), ['Nothing was tested.'])
  })
})
