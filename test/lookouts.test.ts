import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Layer, Option, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { afterLook, nextLook, readSeen, type Seen } from '../src/backend/afterLook.ts'
import { Exec } from '../src/backend/Exec.ts'
import { Lookouts } from '../src/backend/Lookouts.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { ThreadId } from '../src/shared/domain.ts'
import { type Lookout, paceText } from '../src/shared/lookout.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { pretending } from './agents.ts'
import { sleepingMac } from './sleeping.ts'

const HOUR = 3_600_000
const at = (text: string) => new Date(text).getTime()

describe('a look', () => {
  const start = at('2026-12-26T12:00')
  const lookout: Lookout = {
    threadId: ThreadId.make('t'),
    title: 'Servers',
    script: 'servers',
    pace: { _tag: 'Every', minutes: 120, from: start },
    next: start,
    stays: null,
    rows: [],
    seenAt: start,
    gone: [],
    emptySince: null,
    trouble: null,
  }
  const rows = (...names: ReadonlyArray<string>): Seen => ({
    _tag: 'Rows',
    rows: names.map((name) => ({ name, details: '' })),
  })
  /** What the user hears after each look, two hours apart. */
  const heard = (first: Lookout, ...looks: ReadonlyArray<Seen>) => {
    let now = first.seenAt
    let one = first
    const news = looks.map((seen) => {
      now += 2 * HOUR
      const after = afterLook(one, seen, now, false)
      one = after.lookout
      return after.news
    })
    return { news, last: one }
  }

  it('reads a name, a tab and details from each line', () => {
    const read = (stdout: string, code = 0, stderr = '') => readSeen({ code, stdout, stderr })
    assert.deepStrictEqual(read('web-1\teu, up\u001B[1m 2 h\n\n  web-2 \nweb-1\tagain\n\tnameless\n'), {
      _tag: 'Rows',
      rows: [
        { name: 'web-1', details: 'eu, up 2 h' },
        { name: 'web-2', details: '' },
      ],
    })
    assert.deepStrictEqual(read('', 0, 'a warning'), { _tag: 'Rows', rows: [] })
    const why = (seen: Seen) => (seen._tag === 'Trouble' ? seen.why : null)
    assert.strictEqual(why(read('web-1\n', 3, 'trying\ntoken has expired\n')), 'token has expired')
    assert.strictEqual(why(read('no access', 1)), 'no access')
    assert.strictEqual(why(read('', 1)), 'it ended with code 1')
    assert.strictEqual(why(read('a\n'.repeat(200))), null)
    assert.strictEqual(why(read('a\n'.repeat(201))), 'it printed more than 200 lines')
  })

  it('is news only when a name comes or goes', () => {
    const three = { ...lookout, rows: ['web-1', 'web-2', 'web-3'].map((name) => ({ name, details: '' })) }
    const other: Seen = { _tag: 'Rows', rows: three.rows.map(({ name }) => ({ name, details: 'up longer' })) }
    const { last, news } = heard(
      three,
      other,
      rows('web-1', 'web-3'),
      rows('web-1', 'web-2'),
      rows('web-4'),
      rows(),
      rows(),
    )
    assert.deepStrictEqual(news, [
      null,
      'web-2 is gone. 2 left.',
      'web-2 is back, web-3 is gone. 2 left.',
      'web-4 is new, web-1 and web-2 are gone. 1 left.',
      'Nothing left.',
      null,
    ])
    assert.deepStrictEqual(
      last.gone.map(({ name, seenAt }) => [name, (seenAt - start) / HOUR]),
      [
        ['web-4', 8],
        ['web-1', 6],
        ['web-2', 6],
        ['web-3', 4],
      ],
    )
  })

  it('keeps what it saw when it fails, and says so once, or each time that the user asked', () => {
    const trouble: Seen = { _tag: 'Trouble', why: 'token has expired' }
    const seen = { ...lookout, rows: [{ name: 'web-1', details: 'eu' }] }
    const { last, news } = heard(seen, trouble, trouble)
    assert.deepStrictEqual(news, ['Couldn’t look: token has expired.', null])
    assert.deepStrictEqual([last.rows, last.seenAt], [seen.rows, start])
    assert.strictEqual(last.next, start + 6 * HOUR)
    assert.strictEqual(afterLook(last, trouble, start + 5 * HOUR, true).news, 'Couldn’t look: token has expired.')
    const [quiet] = heard(last, rows('web-1')).news
    assert.isNull(quiet)
    assert.lengthOf(heard(last, rows('web-1'), trouble).news.filter(Boolean), 1)
  })

  it('stops a week after nothing was left, unless something comes back', () => {
    const empty = { ...lookout, emptySince: start }
    const after = (hours: number, seen = rows()) => afterLook(empty, seen, start + hours * HOUR, false).lookout.next
    assert.isNotNull(after(167))
    assert.isNull(after(168))
    assert.isNotNull(after(168, rows('web-1')))
  })

  it('says how things are when it only looks once', () => {
    const once: Lookout = { ...lookout, pace: { _tag: 'Once' }, rows: [{ name: 'a', details: '' }] }
    const { last, news } = heard(once, rows('a'))
    assert.deepStrictEqual([news, last.next], [['1 left.'], null])
    const asked = afterLook(once, rows('a'), start - 1, true)
    assert.deepStrictEqual([asked.news, asked.lookout.next], [null, start])
  })

  it('comes at the times that were agreed, and makes up for none', () => {
    const from = at('2026-12-26T14:00')
    const next = (minutes: number, since: string) => nextLook({ _tag: 'Every', minutes, from }, at(since))
    assert.strictEqual(next(120, '2026-12-26T09:00'), from)
    assert.strictEqual(next(120, '2026-12-26T14:00'), at('2026-12-26T16:00'))
    assert.strictEqual(next(120, '2026-12-28T19:10'), at('2026-12-28T20:00'))
    // The clocks change in the night.
    const day = nextLook({ _tag: 'Daily', time: '09:30' }, at('2027-03-27T09:30'))
    assert.strictEqual(day, at('2027-03-28T09:30'))
    assert.isNull(nextLook({ _tag: 'Once' }, from))
  })

  it('says how often', () => {
    const every = (minutes: number) => paceText({ _tag: 'Every', minutes, from: 0 })
    assert.deepStrictEqual([every(5), every(60), every(90)], ['every 5 min', 'every hour', 'every 1 h 30 min'])
    assert.strictEqual(paceText({ _tag: 'Daily', time: '09:30' }), 'every day at 09:30')
  })
})

describe('Lookouts', () => {
  const start = at('2026-12-26T12:00')
  const folder = Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'lookouts-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const realPause = Effect.promise(() => new Promise((done) => setTimeout(done, 5)))
  const pass = Effect.fnUntraced(function* (time: Duration.Input) {
    for (let left = Duration.toMillis(time); left > 0; left -= 60_000) {
      yield* TestClock.adjust(Math.min(60_000, left))
      yield* realPause
    }
  })
  const until = (is: () => boolean) =>
    Effect.gen(function* () {
      while (!is()) yield* realPause
    })
  /** A script that prints what `prints` has, and how often it ran. */
  const setUp = Effect.fnUntraced(function* () {
    const dir = yield* folder
    yield* TestClock.setTime(start)
    const script = { runs: 0, cwd: '', prints: 'a\nb\n', code: 0, hangs: false }
    const run: Exec['Service']['run'] = (command, _, { cwd }) => {
      // Not in a git repo. The real one takes real time.
      if (command === 'git') return Effect.succeed({ code: 128, stdout: '', stderr: '' })
      script.runs++
      script.cwd = cwd
      return script.hangs
        ? Effect.never
        : Effect.succeed({ code: script.code, stdout: script.code === 0 ? script.prints : '', stderr: 'no access' })
    }
    const layer = Lookouts.layer.pipe(
      Layer.provideMerge(Threads.layer),
      Layer.provide(pretending(dir)),
      Layer.provide(Layer.succeed(Exec, { run })),
      Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
      Layer.fresh,
    )
    return { dir, layer, script }
  })
  const chat = Effect.fnUntraced(function* (dir: string) {
    const [lookouts, threads] = [yield* Lookouts, yield* Threads]
    const { id: projectId } = yield* threads.addProject(dir)
    const { id } = yield* threads.createThread(projectId)
    const lookout: Lookout = {
      ...{
        threadId: id,
        title: 'Left',
        script: 'look',
        stays: null,
        gone: [],
        emptySince: null,
        trouble: null,
        seenAt: start,
      },
      pace: { _tag: 'Every', minutes: 120, from: start + 2 * HOUR },
      next: start + 2 * HOUR,
      rows: ['a', 'b'].map((name) => ({ name, details: '' })),
    }
    yield* lookouts.save(lookout, null)
    return { id, projectId, lookout }
  })
  const now = Effect.gen(function* () {
    return Option.getOrThrow(yield* Stream.runHead((yield* Lookouts).all))[0]
  })
  const said = Effect.fnUntraced(function* (id: ThreadId) {
    const items = (yield* (yield* Threads).peek(id))?.items ?? []
    return items.flatMap(({ content }) => (content._tag === 'Notice' ? [content.text] : []))
  })

  it.effect('tell the chat only what comes and goes, and a failure once', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      yield* Effect.gen(function* () {
        const { id } = yield* chat(dir)
        yield* pass('119 minutes')
        assert.strictEqual(script.runs, 0)
        yield* pass('5 minutes')
        assert.deepStrictEqual([script.runs, yield* said(id)], [1, []])
        script.prints = 'a\n'
        yield* pass('2 hours')
        script.code = 1
        yield* pass('4 hours')
        assert.deepStrictEqual(yield* said(id), ['b is gone. 1 left.', 'Couldn’t look: no access.'])
        assert.strictEqual(script.runs, 4)
        const after = yield* now
        assert.deepStrictEqual([after?.rows, after?.trouble], [[{ name: 'a', details: '' }], 'no access'])
        assert.strictEqual(after?.next, start + 10 * HOUR)
        yield* (yield* Lookouts).lookNow(id)
        assert.lengthOf(yield* said(id), 3)
        assert.isNotNull((yield* (yield* Threads).findThread(id)).unread)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait while the chat works or is put away, and then look once for all that they missed', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      yield* Effect.gen(function* () {
        const [lookouts, threads] = [yield* Lookouts, yield* Threads]
        const { id } = yield* chat(dir)
        yield* threads.sendTurn(id, 'wait')
        yield* pass('5 hours')
        assert.strictEqual(script.runs, 0)
        assert.match((yield* Effect.flip(lookouts.lookNow(id))).message, /still working/)
        yield* threads.interrupt(id)
        yield* pass('2 minutes')
        assert.strictEqual(script.runs, 1)
        yield* threads.archive(id, true)
        yield* pass('9 hours')
        assert.strictEqual(script.runs, 1)
        yield* threads.archive(id, false)
        yield* pass('2 minutes')
        assert.strictEqual(script.runs, 2)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait a minute after a sleep, and are there after a restart', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      yield* Effect.scoped(Effect.provide(chat(dir), layer))
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        yield* pass('1 minute')
        yield* mac.sleep(20 * HOUR)
        yield* pass('40 seconds')
        assert.strictEqual(script.runs, 0)
        yield* pass('3 minutes')
        assert.strictEqual(script.runs, 1)
        assert.strictEqual((yield* now)?.next, start + 22 * HOUR)
      }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go with their chat, stop with it, and stay behind in a fork', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      yield* Effect.gen(function* () {
        const [lookouts, threads] = [yield* Lookouts, yield* Threads]
        const { id, lookout } = yield* chat(dir)
        yield* threads.forkThread(id, null)
        const all = Effect.map(Stream.runHead(lookouts.all), Option.getOrThrow)
        assert.deepStrictEqual(
          (yield* all).map(({ threadId }) => threadId),
          [id],
        )
        script.hangs = true
        const looking = yield* Effect.forkChild(lookouts.lookNow(id))
        yield* until(() => script.runs === 1)
        yield* threads.deleteThread(id)
        yield* Effect.promise(() => new Promise((done) => looking.addObserver(done)))
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* all, [])
        assert.match((yield* Effect.flip(lookouts.look(lookout))).message, /no longer exists/)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('stay in the folder that the user agreed to, and under its rules, when the chat goes elsewhere', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      const till = yield* folder
      const { id, projectId } = yield* Effect.gen(function* () {
        const made = yield* chat(dir)
        const line = { _tag: 'Asks', folder: till, repo: till, waits: false }
        const moves = { line, hasGone: false, never: [], since: null, left: [], isConversationLeft: false }
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE threads SET moves = ${JSON.stringify(moves)} WHERE id = ${made.id}`
        return made
      }).pipe(Effect.provide(layer), Effect.scoped)
      yield* Effect.gen(function* () {
        const [lookouts, store, threads] = [yield* Lookouts, yield* Store, yield* Threads]
        yield* threads.answerMove(id, 'go')
        const moved = yield* threads.findThread(id)
        assert.notStrictEqual(moved.projectId, projectId)
        assert.deepStrictEqual((yield* now)?.stays, { projectId, worktree: null })
        yield* lookouts.lookNow(id)
        assert.strictEqual(script.cwd, dir)
        const rule = { command: 'look', instead: '' }
        yield* store.saveNeverRule({ ...rule, id: NeverRuleId.make('a'), projectId: moved.projectId })
        yield* lookouts.lookNow(id)
        assert.isNull((yield* now)?.trouble)
        yield* store.saveNeverRule({ ...rule, id: NeverRuleId.make('b'), projectId })
        yield* lookouts.lookNow(id)
        assert.include((yield* now)?.trouble, 'never run “look”')
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('stay there in the same project too, and say so when that folder is gone', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      const two = yield* folder
      const { id, lookout, projectId } = yield* Effect.gen(function* () {
        const made = yield* chat(dir)
        const line = {
          _tag: 'Moved',
          from: { projectId: made.projectId, worktree: { path: two, base: null } },
          waits: false,
        }
        const moves = { line, hasGone: false, never: [], since: null, left: [], isConversationLeft: false }
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE threads SET moves = ${JSON.stringify(moves)} WHERE id = ${made.id}`
        return made
      }).pipe(Effect.provide(layer), Effect.scoped)
      yield* Effect.gen(function* () {
        const [lookouts, threads] = [yield* Lookouts, yield* Threads]
        yield* threads.answerMove(id, 'back')
        assert.strictEqual((yield* threads.findThread(id)).worktree?.path, two)
        yield* lookouts.lookNow(id)
        assert.strictEqual(script.cwd, dir)

        // The agent goes by itself this time.
        yield* lookouts.save(lookout, lookout.script)
        yield* threads.sendTurn(id, `enter ${dir}`)
        while ((yield* threads.findThread(id)).state._tag !== 'Idle') yield* pass('1 second')
        assert.isNull((yield* threads.findThread(id)).worktree)
        assert.deepStrictEqual((yield* now)?.stays, { projectId, worktree: two })
        yield* lookouts.lookNow(id)
        assert.strictEqual(script.cwd, two)
        rmSync(two, { recursive: true })
        yield* lookouts.lookNow(id)
        assert.strictEqual((yield* now)?.trouble, `its folder is gone: ${two}`)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('never run what the user forbids since, nor for more than five minutes', () =>
    Effect.gen(function* () {
      const { dir, layer, script } = yield* setUp()
      yield* Effect.gen(function* () {
        const { id } = yield* chat(dir)
        script.hangs = true
        yield* pass('127 minutes')
        assert.deepStrictEqual(yield* said(id), ['Couldn’t look: it took more than 5 minutes.'])
        const store = yield* Store
        yield* store.saveNeverRule({ id: NeverRuleId.make('r'), projectId: null, command: 'look', instead: '' })
        yield* pass('2 hours')
        assert.strictEqual(script.runs, 1)
        assert.include((yield* now)?.trouble, 'never run “look”')
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )
})
