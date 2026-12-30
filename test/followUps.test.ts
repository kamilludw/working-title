import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Exit, Layer, Option, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Continuations } from '../src/backend/Continuations.ts'
import { Exec } from '../src/backend/Exec.ts'
import { FollowUps } from '../src/backend/FollowUps.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { AccountId, ItemId, type ThreadId, type ThreadState, UNSET, type Workspace } from '../src/shared/domain.ts'
import type { FollowUp } from '../src/shared/followUp.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { askingIn } from '../src/shared/openQuestions.ts'
import { Rejected } from '../src/shared/rejected.ts'
import { pretending } from './agents.ts'
import { sleepingMac } from './sleeping.ts'

const at = (text: string) => new Date(text).getTime()

const layerOn = (dir: string, threads = Threads.layer) =>
  // One after the other, as in the app: which is first to look after a start matters.
  Continuations.pipe(
    Layer.provideMerge(FollowUps.layer),
    Layer.provideMerge(threads),
    Layer.provide(Preferences.layer),
    Layer.provide(pretending(dir)),
    // Not in a git repo. The real one takes real time, which the clock of the test would run ahead of.
    Layer.provide(Layer.succeed(Exec, { run: () => Effect.succeed({ code: 128, stdout: '', stderr: '' }) })),
    Layer.provide(Store.layer(join(dir, 'data.db'))),
    Layer.fresh,
  )
const folder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'follow-ups-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
/** In small steps: a chat that starts looks at files, which takes real time, and gives up on them by this clock. */
const pass = Effect.fnUntraced(function* (time: Duration.Input) {
  const threads = yield* Threads
  const all = Duration.toMillis(time)
  const step = Math.max(5_000, all / 200)
  const realPause = Effect.promise(() => new Promise((done) => setTimeout(done, 5)))
  // Or what may take 10 seconds, such as saving the files, has none of them.
  const started = Effect.gen(function* () {
    while ((yield* Stream.runHead(threads.workspace)).pipe(Option.exists(isAnyStarting))) yield* realPause
  })
  yield* started
  for (let left = all; left > 0; left -= step) {
    yield* TestClock.adjust(Math.min(step, left))
    yield* realPause
    yield* started
  }
})
const isAnyStarting = ({ threads }: Workspace) => threads.some(({ state }) => state._tag === 'Starting')
const waiting = Effect.gen(function* () {
  const [all] = yield* Stream.runCollect(Stream.take((yield* FollowUps).all, 1))
  return all?.map(({ text }) => text)
})
const said = (id: ThreadId) =>
  Effect.gen(function* () {
    const items = (yield* (yield* Threads).peek(id))?.items ?? []
    return items.flatMap(({ content }) =>
      content._tag === 'UserMessage' ? [content.text] : content._tag === 'Notice' ? [`(${content.text})`] : [],
    )
  })
const until = Effect.fnUntraced(function* (id: ThreadId, tag: ThreadState['_tag']) {
  yield* (yield* Threads).workspace.pipe(
    Stream.takeUntil(({ threads }) => threads.find((thread) => thread.id === id)?.state._tag === tag),
    Stream.runDrain,
  )
})
const chat = (dir: string) =>
  Effect.gen(function* () {
    const threads = yield* Threads
    const { id: projectId } = yield* threads.addProject(dir)
    const { id } = yield* threads.createThread(projectId)
    return { id, projectId }
  })

describe('FollowUps', () => {
  it.effect('leave Claude the permission and what it has running, but for one from before it finished alone', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const given: Array<unknown> = []
      const noting = Layer.effect(
        Threads,
        Effect.map(Threads, (threads) =>
          Threads.of({
            ...threads,
            sendTurn: (...message) => {
              given.push([message[1], message[6]])
              return threads.sendTurn(...message)
            },
          }),
        ),
      ).pipe(Layer.provideMerge(Threads.layer))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const due = at('2026-12-23T08:10')
        const chats = []
        for (const text of ['new', 'old']) {
          const { id } = yield* threads.createThread(projectId)
          yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
          yield* threads.setPermission(id, 'full')
          if (text === 'new') yield* threads.sendTurn(id, 'serve')
          yield* until(id, 'Idle')
          yield* followUps.save({ threadId: id, text, at: due })
          chats.push(id)
        }
        const db = new DatabaseSync(join(dir, 'data.db'))
        db.exec("UPDATE follow_ups SET finishes = 0 WHERE text = 'old'")
        db.close()
        yield* pass('11 minutes')
        const [first, second] = yield* Effect.forEach(chats, threads.findThread)
        assert.deepStrictEqual([first?.permission, second?.permission], ['full', 'edit'])
        assert.lengthOf(first?.background ?? [], 1)
        assert.deepStrictEqual(given.slice(1).toSorted(), [
          ['new', { worksApart: false }],
          ['old', undefined],
        ])
      }).pipe(Effect.provide(layerOn(dir, noting)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go on in the same chat when due, also an archived one, and Codex never with full access', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id } = yield* chat(dir)
        yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
        yield* threads.setPermission(id, 'full')
        const followUp = { threadId: id, text: 'and now?', at: at('2026-12-23T09:30') }
        assert.match((yield* Effect.flip(followUps.save({ ...followUp, text: ' ' }))).message, /Write a message/)
        assert.match((yield* Effect.flip(followUps.save({ ...followUp, at: 5 }))).message, /passed/)
        yield* followUps.save({ ...followUp, text: 'first idea' })
        yield* followUps.save(followUp)
        yield* threads.archive(id, true)
        yield* pass('89 minutes')
        assert.deepStrictEqual(yield* waiting, ['and now?'])
        assert.deepStrictEqual(yield* said(id), [])
        yield* pass('2 minutes')
        assert.deepStrictEqual(yield* said(id), [
          '(This follow-up runs with Edit files instead of Full access, as nobody may be watching.)',
          'and now?',
        ])
        const { archived, permission } = yield* threads.findThread(id)
        assert.deepStrictEqual({ archived, permission }, { archived: false, permission: 'edit' })
        assert.deepStrictEqual(yield* waiting, [])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('are the user’s own words, but for those of an agent that the user left as they were', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const due = at('2026-12-23T08:10')
        const chatWith = Effect.fnUntraced(function* (set: (followUp: FollowUp) => Effect.Effect<void, Rejected>) {
          const { id: threadId } = yield* threads.createThread(projectId)
          yield* set({ threadId, text: 'and now?', at: due })
          return threadId
        })
        const byAgent = (followUp: FollowUp) => followUps.save(followUp, { replaces: null })
        const own = yield* chatWith(followUps.save)
        const agents = yield* chatWith(byAgent)
        const moved = yield* chatWith((followUp) =>
          Effect.andThen(byAgent({ ...followUp, at: due + 3_600_000 }), followUps.save(followUp)),
        )
        const reworded = yield* chatWith((followUp) =>
          Effect.andThen(byAgent({ ...followUp, text: 'x' }), followUps.save(followUp)),
        )
        yield* pass('11 minutes')
        const sent = (id: ThreadId) =>
          Effect.map(threads.peek(id), (transcript) =>
            transcript?.items.flatMap(({ content }) =>
              content._tag === 'UserMessage' ? [[content.by, content.text]] : [],
            ),
          )
        const users = [[undefined, 'and now?']]
        const itself = [['followUp', 'You set this follow-up yourself; the user agreed to it.\n\nand now?']]
        assert.deepStrictEqual(yield* sent(own), users)
        assert.deepStrictEqual(yield* sent(agents), itself)
        assert.deepStrictEqual(yield* sent(moved), itself)
        assert.deepStrictEqual(yield* sent(reworded), users)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('answer no question that came after they were written', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id } = yield* chat(dir)
        const open = Effect.map(threads.peek(id), (now) => askingIn(now?.items ?? [], { queue: [], handed: [] }).length)
        yield* followUps.save({ threadId: id, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* threads.sendTurn(id, 'ask aside one')
        yield* until(id, 'Idle')
        yield* pass('11 minutes')
        assert.include(yield* said(id), 'and now?')
        assert.strictEqual(yield* open, 1)

        yield* until(id, 'Idle')
        yield* followUps.save({ threadId: id, text: 'as I said', at: at('2026-12-23T08:20') })
        yield* pass('11 minutes')
        assert.include(yield* said(id), 'as I said')
        assert.strictEqual(yield* open, 0)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait for a busy chat, and go with a deleted one', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: other } = yield* threads.createThread(projectId)
        yield* threads.sendTurn(id, 'wait')
        yield* threads.queueMessage(id, { text: 'if it passed', images: [] }, 'afterTurn')
        yield* followUps.save({ threadId: id, text: 'and now?', at: at('2026-12-23T09:30') })
        yield* followUps.save({ threadId: other, text: 'gone', at: at('2026-12-23T09:30') })
        yield* threads.deleteThread(other)
        yield* pass('2 hours')
        assert.deepStrictEqual(yield* said(id), ['wait'])
        assert.deepStrictEqual(yield* waiting, ['and now?'])
        yield* threads.interrupt(id)
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(id), ['wait', '(Stopped.)', 'and now?'])
        // What waits for the user since Stop still does.
        yield* until(id, 'Idle')
        const { queue } = yield* threads.findThread(id)
        assert.deepStrictEqual(
          queue.map(({ text }) => text),
          ['if it passed'],
        )
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait while a deleted chat can still come back, also over a restart', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const { gone, old, put } = yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: gone, projectId } = yield* chat(dir)
        const [{ id: old }, { id: back }, { id: put }] = [
          yield* threads.createThread(projectId),
          yield* threads.createThread(projectId),
          yield* threads.createThread(projectId),
        ]
        for (const threadId of [gone, old, back, put])
          yield* followUps.save({ threadId, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* threads.archive(old, true)
        yield* threads.archive(put, true)
        for (const id of [gone, old, back, put]) yield* threads.archive(id, 'leaving')
        yield* pass('11 minutes')
        for (const id of [gone, old, back, put]) assert.deepStrictEqual(yield* said(id), [])
        assert.lengthOf((yield* waiting) ?? [], 4)
        yield* threads.archive(back, false)
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(back), ['and now?'])
        return { gone, old, put }
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        yield* pass('1 minute')
        for (const id of [gone, old, put]) assert.deepStrictEqual(yield* said(id), [])
        // Back in the archive, it is an ordinary chat of that again.
        yield* threads.archive(put, true)
        yield* threads.deleteThread(gone)
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(put), ['and now?'])
        assert.deepStrictEqual(yield* said(old), [])
        assert.deepStrictEqual(yield* waiting, ['and now?'])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go once after being missed, and only say so when that was long ago', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const [soon, late] = yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: other } = yield* threads.createThread(projectId)
        yield* followUps.save({ threadId: other, text: 'long ago', at: at('2026-12-23T09:30') })
        yield* threads.archive(other, true)
        yield* followUps.save({ threadId: id, text: 'just missed', at: at('2026-12-24T09:30') })
        return [id, other]
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      if (!soon || !late) return assert.fail('no chats')
      yield* TestClock.setTime(at('2026-12-24T10:00'))
      yield* Effect.gen(function* () {
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(soon), ['just missed'])
        const [notice] = yield* said(late)
        assert.match(
          notice ?? '',
          /^\(This follow-up was not sent, as it was due more than 12 hours ago, at .*\n\nlong ago\)$/s,
        )
        const { archived, unread } = yield* (yield* Threads).findThread(late)
        assert.isFalse(archived)
        assert.isNumber(unread)
        assert.deepStrictEqual(yield* waiting, [])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('are still in the chat, once, when the app quits while they go', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const sending = yield* Deferred.make<void>()
      const by: Array<string | undefined> = []
      const slow = Layer.effect(
        Threads,
        Effect.map(Threads, (threads) =>
          Threads.of({
            ...threads,
            sendTurn: (...message) => {
              by.push(message[3])
              return Deferred.succeed(sending, undefined).pipe(
                Effect.andThen(Effect.promise(() => new Promise((done) => setTimeout(done, 50)))),
                Effect.andThen(threads.sendTurn(...message)),
              )
            },
          }),
        ),
      ).pipe(Layer.provideMerge(Threads.layer))
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const app = yield* Scope.make()
      const id = yield* Effect.gen(function* () {
        const { id } = yield* chat(dir)
        yield* (yield* FollowUps).save({ threadId: id, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* TestClock.adjust('11 minutes')
        yield* Deferred.await(sending)
        // Not as a message that the user sends.
        assert.deepStrictEqual(by, ['later'])
        return id
      }).pipe(Effect.provide(yield* Layer.buildWithScope(layerOn(dir, slow), app)))
      yield* Scope.close(app, Exit.void)

      yield* Effect.gen(function* () {
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* waiting, [])
        const first = yield* Stream.runHead((yield* Threads).watch(id))
        assert.lengthOf(JSON.stringify(first).match(/"text":"and now\?"/g) ?? [], 1)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait after a sleep until the Mac is there to stay, and let “Continue at …” go first', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const now = Date.now()
      yield* TestClock.setTime(now)
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id } = yield* chat(dir)
        yield* threads.sendTurn(id, 'limit 3600')
        yield* until(id, 'Failed')
        yield* threads.continueAfterLimit(id)
        yield* followUps.save({ threadId: id, text: 'and now?', at: now + 5_400_000 })
        yield* pass('1 minute')
        for (let wake = 0; wake < 4; wake++) {
          yield* mac.sleep(1_800_000)
          yield* pass('25 seconds')
        }
        assert.lengthOf((yield* threads.findThread(id)).queue, 1)
        assert.deepStrictEqual(yield* waiting, ['and now?'])
        yield* pass('1 minute')
        yield* until(id, 'Idle')
        yield* pass('1 minute')
        assert.deepStrictEqual((yield* said(id)).slice(-2), [GO_ON.text, 'and now?'])
        assert.deepStrictEqual(yield* waiting, [])
      }).pipe(Effect.provide(layerOn(dir).pipe(Layer.provide(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('don’t count the wait after a sleep as being late, nor does “Continue at …”', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const now = Date.now()
      yield* TestClock.setTime(now)
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: limited } = yield* threads.createThread(projectId)
        yield* threads.sendTurn(limited, 'limit 3600')
        yield* until(limited, 'Failed')
        yield* threads.continueAfterLimit(limited)
        const [next] = (yield* threads.findThread(limited)).queue
        if (next?.at === undefined) return assert.fail('nothing goes on')
        yield* followUps.save({ threadId: id, text: 'and now?', at: next.at })
        // Until half a minute before they are 12 hours late.
        yield* mac.sleep(next.at - now + 12 * 3_600_000 - 30_000)
        yield* pass('2 minutes')
        assert.deepStrictEqual(yield* said(id), ['and now?'])
        assert.lengthOf((yield* threads.findThread(limited)).queue, 0)
      }).pipe(Effect.provide(layerOn(dir).pipe(Layer.provide(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('leave alone what the agent has running, which another permission would stop', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: full, projectId } = yield* chat(dir)
        const { id: edit } = yield* threads.createThread(projectId)
        for (const id of [full, edit]) yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
        yield* threads.setPermission(full, 'full')
        yield* threads.setPermission(edit, 'edit')
        for (const id of [full, edit]) {
          yield* threads.sendTurn(id, 'serve')
          yield* until(id, 'Idle')
          yield* followUps.save({ threadId: id, text: 'still there?', at: at('2026-12-23T08:10') })
        }
        yield* pass('11 minutes')
        assert.deepStrictEqual(yield* said(full), [
          'serve',
          '(This follow-up could not be sent. It runs with Edit files, and changing to that would stop what the agent left running.\n\nstill there?)',
        ])
        assert.deepStrictEqual(yield* said(edit), ['serve', 'still there?'])
        for (const id of [full, edit]) assert.lengthOf((yield* threads.findThread(id)).background, 1)
        const { permission, unread } = yield* threads.findThread(full)
        assert.strictEqual(permission, 'full')
        assert.isNumber(unread)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('let “Continue at …” go first', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const now = Date.now()
      yield* TestClock.setTime(now)
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: archived } = yield* threads.createThread(projectId)
        for (const thread of [id, archived]) {
          yield* threads.sendTurn(thread, 'limit 3600')
          yield* until(thread, 'Failed')
          yield* threads.continueAfterLimit(thread)
        }
        const [next] = (yield* threads.findThread(id)).queue
        if (next?.at === undefined) return assert.fail('nothing goes on')
        yield* followUps.save({ threadId: id, text: 'and now?', at: now + 1_800_000 })
        yield* followUps.save({ threadId: archived, text: 'and here?', at: next.at })
        yield* threads.archive(archived, true)
        yield* TestClock.setTime(next.at - 1_000)
        assert.lengthOf((yield* threads.findThread(id)).queue, 1)
        assert.deepStrictEqual(yield* waiting, ['and now?', 'and here?'])
        yield* pass('10 seconds')
        yield* until(id, 'Idle')
        yield* pass('30 seconds')
        assert.deepStrictEqual((yield* said(id)).slice(-2), [GO_ON.text, 'and now?'])
        // Nothing goes on by itself in the archive.
        assert.deepStrictEqual(yield* waiting, ['and here?'])
        yield* pass('1 minute')
        assert.strictEqual((yield* said(archived)).at(-1), 'and here?')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('let “Continue at …” go first after a restart too', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const now = Date.now()
      yield* TestClock.setTime(now)
      const id = yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id } = yield* chat(dir)
        yield* threads.sendTurn(id, 'limit 3600')
        yield* until(id, 'Failed')
        yield* threads.continueAfterLimit(id)
        yield* followUps.save({ threadId: id, text: 'and now?', at: now + 5_400_000 })
        return id
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      yield* TestClock.setTime(now + 10_800_000)
      yield* Effect.gen(function* () {
        yield* pass('10 seconds')
        yield* until(id, 'Idle')
        yield* pass('30 seconds')
        assert.deepStrictEqual((yield* said(id)).slice(-2), [GO_ON.text, 'and now?'])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait for a worktree that is being made, and don’t go to the project folder without it', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: failing } = yield* threads.createThread(projectId)
        const { id: other } = yield* threads.createThread(projectId)
        const { id: lucky } = yield* threads.createThread(projectId)
        const made = yield* Deferred.make<void>()
        const worktree = { path: dir, base: null }
        yield* threads.prepareWorktree(id, () => Effect.as(Deferred.await(made), { worktree, notices: [] }))
        yield* threads.prepareWorktree(failing, () =>
          Effect.andThen(Deferred.await(made), new Rejected({ message: 'No room.' })),
        )
        for (const threadId of [id, failing, other])
          yield* followUps.save({ threadId, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* pass('11 minutes')
        assert.deepStrictEqual(yield* said(other), ['and now?'])
        assert.deepStrictEqual(yield* waiting, ['and now?', 'and now?'])
        yield* Deferred.succeed(made, undefined)
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(id), ['and now?'])
        assert.deepStrictEqual(yield* said(failing), [
          '(No room.)',
          '(This follow-up could not be sent. This chat has no worktree.\n\nand now?)',
        ])
        assert.deepStrictEqual(yield* waiting, [])

        // It got one the second time.
        const followUp = { threadId: lucky, text: 'and then?', at: at('2026-12-23T09:00') }
        yield* threads.prepareWorktree(lucky, () => new Rejected({ message: 'No room.' }))
        yield* pass('1 minute')
        assert.match((yield* Effect.flip(followUps.save(followUp))).message, /no worktree/)
        const again = yield* Deferred.make<void>()
        yield* threads.prepareWorktree(lucky, () => Effect.as(Deferred.await(again), { worktree, notices: [] }))
        yield* followUps.save(followUp)
        yield* Deferred.succeed(again, undefined)
        yield* pass('1 minute')
        yield* followUps.save(followUp)
        yield* pass('1 hour')
        assert.deepStrictEqual(yield* said(lucky), ['(No room.)', 'and then?'])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('don’t go to the project folder after a restart either', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const [failed, crashed] = yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id, projectId } = yield* chat(dir)
        const { id: other } = yield* threads.createThread(projectId)
        yield* threads.prepareWorktree(id, () => new Rejected({ message: 'No room.' }))
        for (const threadId of [id, other])
          yield* followUps.save({ threadId, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* pass('1 minute')
        return [id, other]
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      if (!failed || !crashed) return assert.fail('no chats')
      // As a crash would leave it.
      const db = new DatabaseSync(join(dir, 'data.db'))
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('preparing', ?)").run(
        JSON.stringify([[crashed, null]]),
      )
      db.close()
      yield* TestClock.setTime(at('2026-12-23T08:11'))
      yield* Effect.gen(function* () {
        yield* pass('1 minute')
        const refused = '(This follow-up could not be sent. This chat has no worktree.\n\nand now?)'
        assert.deepStrictEqual(yield* said(failed), ['(No room.)', refused])
        const [why, ...rest] = yield* said(crashed)
        assert.match(why ?? '', /before the worktree was ready/)
        assert.deepStrictEqual(rest, [refused])
        // Nor is there a next one: what was said since then didn't make a worktree.
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const next = { threadId: failed, text: 'and now?', at: at('2026-12-23T08:20') }
        assert.strictEqual(
          (yield* Effect.flip(followUps.save(next))).message,
          'This chat has no worktree. Send a first message, or choose a worktree.',
        )
        yield* threads.sendTurn(failed, 'work here then')
        // The fake agent takes its time.
        yield* pass('1 minute')
        yield* followUps.save(next)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go to a brought-in chat without a message of the user, and to its fork, though a command failed', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const content = { _tag: 'Command', command: 'make lint', output: 'No rule' } as const
        const last = ItemId.make('last')
        const { id } = yield* threads.adoptThread(
          projectId,
          { id: AccountId.make('claude'), provider: 'claude', kind: 'own', name: 'Claude' },
          {
            providerThreadId: 'theirs',
            title: 'A long run',
            worktree: null,
            items: [
              { id: ItemId.make('broken'), status: 'failed', content },
              { id: last, status: 'completed', content },
            ],
          },
        )
        const { id: fork } = yield* threads.forkThread(id, last)
        for (const threadId of [id, fork])
          yield* followUps.save({ threadId, text: 'and now?', at: at('2026-12-23T08:10') })
        yield* pass('11 minutes')
        for (const threadId of [id, fork]) assert.include(yield* said(threadId), 'and now?')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go however late to a chat that was busy all the while, and can be corrected meanwhile', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [followUps, threads] = [yield* FollowUps, yield* Threads]
        const { id } = yield* chat(dir)
        yield* threads.sendTurn(id, 'wait')
        yield* until(id, 'Running')
        const followUp = { threadId: id, text: 'and now?', at: at('2026-12-23T18:00:20') }
        yield* followUps.save(followUp)
        yield* TestClock.setTime(at('2026-12-23T18:01'))
        // The form has no seconds.
        yield* followUps.save({ ...followUp, text: 'and then?', at: at('2026-12-23T18:00') })
        const refused = yield* Effect.flip(followUps.save({ ...followUp, at: at('2026-12-23T17:59') }))
        assert.match(refused.message, /passed/)
        yield* pass('14 hours')
        assert.deepStrictEqual(yield* waiting, ['and then?'])
        yield* threads.interrupt(id)
        yield* until(id, 'Idle')
        yield* pass('1 minute')
        assert.deepStrictEqual(yield* said(id), ['wait', '(Stopped.)', 'and then?'])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )
})
