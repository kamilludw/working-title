import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { assert, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Drivers } from '../src/backend/Driver.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { conversationsOf, KeepConversations } from '../src/backend/keepConversations.ts'
import { Store, type ThreadRow } from '../src/backend/Store.ts'
import { AccountId, ItemId } from '../src/shared/domain.ts'
import { pretending } from './agents.ts'

const [CLAUDE, CODEX, WORK] = ['claude', 'codex', 'work'].map((id) => AccountId.make(id)) as [
  ...[AccountId, AccountId, AccountId],
]
const at = ItemId.make('at')
const known = { context: null, sharedSeen: null, upTo: at }
const none = { away: {}, copyOf: null, providerThreadId: null, providerThreadOf: null, short: null, wholes: [] }

it('knows every conversation that a chat can still go on from', () => {
  assert.deepStrictEqual(conversationsOf(none), [])
  const copyOf = { account: CLAUDE, cwd: '/', message: at, providerThreadId: 'first', reply: null }
  assert.deepStrictEqual(conversationsOf({ ...none, copyOf }), [{ account: CLAUDE, id: 'first' }])
  const row = {
    ...{ ...none, providerThreadId: 'own', providerThreadOf: CLAUDE },
    ...{ away: { [WORK]: { ...known, providerThreadId: 'away' } } },
    ...{ short: { ...known, of: 'own', providerThreadId: 'short', cwd: '/', from: 0, summary: null } },
    ...{ wholes: [{ ...known, account: CLAUDE, cwd: '/', item: at, providerThreadId: 'whole' }] },
  }
  assert.deepStrictEqual(
    conversationsOf(row).map(({ account, id }) => `${account} ${id}`),
    ['claude own', 'claude short', 'work away', 'claude whole'],
  )
})

it.effect('has Claude’s kept once a day, for all chats that are there', () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), 'keep-'))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    )
    const rows = [
      { ...none, archived: true, providerThreadId: 'one', providerThreadOf: CLAUDE },
      { ...none, providerThreadId: 'codex', providerThreadOf: CODEX, away: { [CLAUDE]: { providerThreadId: 'two' } } },
    ] as unknown as ReadonlyArray<ThreadRow>
    const kept: Array<unknown> = []
    const drivers = Layer.effect(
      Drivers,
      Effect.map(Drivers, (all) => {
        const keep = (ids: ReadonlyArray<string>, since: number) => Effect.sync(() => void kept.push([ids, since]))
        return { ...all, claude: { ...all.claude, keep } }
      }),
    ).pipe(Layer.provide(fakeDriver.layer))
    const store = Layer.effect(
      Store,
      Effect.map(Store, (own) => ({ ...own, threads: Effect.succeed(rows) })),
    ).pipe(Layer.provide(Store.layer(join(dir, 'data.db'))))
    yield* Layer.build(KeepConversations.pipe(Layer.provide(pretending(dir, drivers)), Layer.provide(store)))
    const days = 86_400_000
    const pass = (time: number) =>
      Effect.andThen(
        TestClock.adjust(time),
        Effect.promise(() => setTimeout(100)),
      )
    yield* pass(60_000)
    assert.lengthOf(kept, 0)
    yield* pass(60_000)
    assert.deepStrictEqual(kept, [[['one', 'two'], 120_000 - 20 * days]])
    yield* pass(days)
    assert.lengthOf(kept, 2)
  }),
)
