import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Layer, Logger, Option, Queue, type Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent } from '../src/backend/Driver.ts'
import { type DraftOf, verdictIn } from '../src/backend/draft/prompt.ts'
import type { NewSchedule } from '../src/backend/Schedules.ts'
import {
  AccountId,
  type Approval,
  ApprovalId,
  type Item,
  ItemId,
  isActive,
  mayGoOn,
  type ThreadId,
} from '../src/shared/domain.ts'
import { pretendingIn } from './agents.ts'
import { setupWith } from './careSetup.ts'
import { sleepingMac } from './sleeping.ts'

describe('what a comparison says', () => {
  it('is no news only if it says so', () => {
    assert.strictEqual(verdictIn('Backup: fine, fine, same.\nnews: no\nblind: no'), 'same')
    assert.strictEqual(verdictIn('Mail: no access, no access, same.\n**news:** No\n**blind:** Yes'), 'blind')
    assert.strictEqual(verdictIn('news: yes\nblind: yes'), 'news')
    // The last one counts, as the lines before may quote something.
    assert.strictEqual(verdictIn('news: no\nnews: yes\nblind: no'), 'news')
    for (const answer of ['', 'All the same.', 'news: not sure', 'There is no news: no'])
      assert.strictEqual(verdictIn(answer), 'news', answer)
  })
})

/** What an agent does with its next turn. */
type Next =
  | {
      readonly says: string
      readonly before?: ReadonlyArray<ProviderEvent>
      readonly after?: ReadonlyArray<ProviderEvent>
    }
  | { readonly fails: string; readonly resetsAt?: number }
  | 'signed out'
  | 'asks'

const at = (text: string) => new Date(text).getTime()
const itemOf = (content: Item['content']): ProviderEvent => ({
  _tag: 'ItemUpdated',
  item: { id: ItemId.make(`${Math.random()}`), status: 'completed', content },
})
const ASKED = ApprovalId.make('a')
const approval: Approval = {
  ...({ _tag: 'Action', id: ASKED, title: 'Run a command?', detail: 'ls', reason: null } as const),
  options: ['accept', 'decline'],
}
/** Reports that are the same but for the time in them, and those of what can't be reached. */
const FINE = 'All backups are there.'
const BROKEN = 'The backup of today is missing.'
const NO_MAIL = 'I can’t look: the mail needs a sign-in.'

const play = Effect.gen(function* () {
  yield* TestClock.setTime(at('2026-12-23T07:55'))
  const agent = {
    next: { says: FINE } as Next,
    /** What it was asked to compare. */
    compared: [] as Array<string>,
    answer: null as Effect.Effect<string, ProviderError> | null,
    turns: 0,
    week: { percent: 0, resetsAt: null as number | null },
  }
  const driver = {
    usage: () => Effect.succeed({ limits: [], allowed: true }),
    models: () => Effect.succeed({ defaults: { model: null, effort: null, speed: null, ultracode: null }, models: [] }),
    skills: () => Effect.succeed([]),
    draft: ({ text }: DraftOf) => {
      agent.compared.push(text)
      const [, , last, newest] = text.split(/:\n```\n|\n```\n\n[^`]*:\n```\n|\n```\n\n/)
      const isSame = last === newest
      return (
        agent.answer ??
        Effect.succeed(`news: ${isSame ? 'no' : 'yes'}\nblind: ${newest?.includes('can’t look') ? 'yes' : 'no'}`)
      )
    },
    start: () =>
      agent.next === 'signed out'
        ? new ProviderError({ message: 'The login has expired.', isSignedOut: true })
        : Effect.map(Queue.make<ProviderEvent, ProviderError>(), (events) => ({
            providerThreadId: `${Math.random()}`,
            events: Stream.fromQueue(events),
            sendTurn: () => {
              const { next } = agent
              agent.turns++
              const begins = { _tag: 'TurnStarted' } as const
              if (next === 'signed out') return Effect.die('It never started.')
              if (next === 'asks') return Queue.offerAll(events, [begins, { _tag: 'ApprovalRequested', approval }])
              if ('fails' in next) {
                const obstacle = { _tag: 'Limit', limit: null, resetsAt: next.resetsAt ?? null } as const
                const failure = { reason: next.fails, ...(next.resetsAt !== undefined && { obstacle }) }
                return Queue.offerAll(events, [begins, { _tag: 'TurnEnded', failure }])
              }
              return Queue.offerAll(events, [
                begins,
                ...(next.before ?? []),
                itemOf({ _tag: 'AgentMessage', text: next.says }),
                ...(next.after ?? []),
                { _tag: 'TurnEnded', failure: null },
              ])
            },
            respond: () =>
              Queue.offerAll(events, [
                itemOf({ _tag: 'AgentMessage', text: FINE }),
                { _tag: 'TurnEnded', failure: null },
              ]),
            isNeeded: Effect.succeed(false),
            isAwaiting: Effect.succeed(false),
          })),
  } as unknown as ProviderDriver
  const mac = yield* sleepingMac
  const { launch, folder } = yield* setupWith((dir) =>
    Layer.mergeAll(
      pretendingIn(agent.week)(dir),
      Layer.succeed(Drivers, { codex: driver, claude: driver, local: driver }),
    ),
  )
  const start = Effect.provide(launch, mac.layer)
  let app = yield* start
  yield* Effect.addFinalizer(() => app.quit)
  const wanted: NewSchedule = {
    ...{ id: null, projectId: app.projectId, name: 'Backups', message: 'Look at the backups', on: true },
    ...{ account: AccountId.make('claude'), permission: 'edit', finishes: true, tellsEach: false },
    when: { _tag: 'Hourly', days: [0, 1, 2, 3, 4, 5, 6], every: 1 },
  }
  const pause = Effect.promise(() => setTimeout(20))
  const chats = Effect.suspend(() =>
    Effect.map(Stream.runHead(app.threads.workspace), (first) => Option.getOrThrow(first).threads),
  )
  const plan = Effect.suspend(() =>
    Effect.map(Stream.runHead(app.schedules.all), (first) => Option.getOrThrow(first)[0]),
  )
  /** Until nothing works any more but what waits for the user. */
  const settle = Effect.gen(function* () {
    for (let quiet = 0; quiet < 5; ) {
      yield* pause
      const isBusy =
        Option.getOrThrow(yield* Stream.runHead(app.threads.isUnderway)) ||
        (yield* chats).some(({ state }) => (isActive(state) && state._tag !== 'AwaitingApproval') || mayGoOn(state))
      quiet = isBusy ? 0 : quiet + 1
    }
  })
  /** The time until a moment passes, and everything ends that starts then. */
  const until = Effect.fnUntraced(function* (moment: string) {
    while ((yield* now) < at(moment)) {
      yield* TestClock.adjust(Math.min(at(moment) - (yield* now), 600_000))
      yield* settle
    }
  })
  const now = Effect.provide(Clock.currentTimeMillis, mac.layer)
  /** The chats outside the archive, the newest first, with a dot where there is one. */
  const shown = Effect.map(chats, (all) =>
    all.filter(({ archived }) => !archived).map(({ unread }) => (unread === null ? 'read' : 'unread')),
  )
  const inArchive = Effect.map(chats, (all) => all.filter(({ archived }) => archived).length)
  /** The user looks at a chat, and elsewhere. */
  const read = Effect.fnUntraced(function* (id: ThreadId) {
    yield* app.threads.look([id], true)
    yield* app.threads.look([], true)
  })
  const newest = Effect.map(chats, (all) => {
    const [first] = all.filter(({ archived }) => !archived)
    return first?.id ?? assert.fail('no chat')
  })
  return {
    ...{ agent, folder, wanted, chats, plan, settle, until, shown, inArchive, read, newest },
    app: () => app,
    ...{ pause, sleep: mac.sleep },
    restart: Effect.gen(function* () {
      yield* app.quit
      app = yield* start
    }),
  }
})

const run = <A, E>(name: string, test: Effect.Effect<A, E, Scope.Scope>) =>
  it.effect(name, () => test.pipe(Effect.scoped, Effect.provide(Logger.layer([]))), 60_000)

describe('a schedule that only tells what is new', () => {
  run(
    'tells once of three equal reports, keeps one of the quiet runs, and says since when',
    Effect.gen(function* () {
      const { agent, app, inArchive, newest, plan, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      assert.deepStrictEqual(app().told(), [FINE])
      yield* read(yield* newest)
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual([app().told(), agent.turns, agent.compared.length], [[FINE], 3, 2])
      assert.deepStrictEqual(yield* shown, ['read'])
      assert.strictEqual(yield* inArchive, 1)
      const last = (yield* plan)?.last
      assert(last?.how._tag === 'Same')
      assert.closeTo(last.how.since, at('2026-12-23T08:00'), 60_000)
      assert.closeTo(last.at, at('2026-12-23T10:00'), 60_000)
    }),
  )
  run(
    'does not take what it says of the plan for news',
    Effect.gen(function* () {
      const { agent, app, inArchive, sleep, until, wanted } = yield* play
      Object.assign(agent.week, { percent: 40, resetsAt: at('2026-12-24T07:00') })
      yield* app().schedules.save({ ...wanted, when: { _tag: 'LeftOver' } })
      yield* until('2026-12-23T08:10')
      assert.deepStrictEqual(app().told(), [FINE])
      Object.assign(agent.week, { percent: 50, resetsAt: at('2026-12-31T07:00') })
      yield* sleep(7 * 24 * 3_600_000)
      yield* until('2026-12-30T08:30')
      assert.deepStrictEqual([app().told(), agent.turns, yield* inArchive], [[FINE], 2, 1])
    }),
  )
  run(
    'keeps a quiet run that the user reads or has a follow-up in',
    Effect.gen(function* () {
      const { app, chats, folder, inArchive, until, wanted } = yield* play
      const quiet = Effect.map(chats, (all) => all.find(({ archived }) => archived)?.id ?? assert.fail('none is quiet'))
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T09:01')
      yield* app().threads.look([yield* quiet], true)
      yield* until('2026-12-23T10:01')
      assert.strictEqual(yield* inArchive, 2)
      yield* app().threads.look([], true)
      const db = new DatabaseSync(join(folder, '..', 'data.db'))
      db.prepare('INSERT INTO follow_ups (threadId, text, at) VALUES (?, ?, ?)').run(
        ...[yield* quiet, 'And now?', at('2026-12-30T08:00')],
      )
      db.close()
      yield* until('2026-12-23T11:01')
      assert.strictEqual(yield* inArchive, 3)
      yield* until('2026-12-23T12:01')
      assert.strictEqual(yield* inArchive, 3)
    }),
  )
  run(
    'tells of a run that set something aside, and keeps it until the user has seen that',
    Effect.gen(function* () {
      const { agent, app, folder, inArchive, newest, read, shown, until, wanted } = yield* play
      const change = (sql: string) => {
        const db = new DatabaseSync(join(folder, '..', 'data.db'))
        db.exec(sql)
        db.close()
      }
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      yield* read(yield* newest)
      agent.answer = Effect.sync(() => {
        change(`INSERT INTO set_aside (threadId, projectId, title, text)
          SELECT id, projectId, 'a bug', 'a.ts:1' FROM threads ORDER BY rowid DESC LIMIT 1`)
        return 'news: no\nblind: no'
      })
      yield* until('2026-12-23T09:01')
      assert.deepStrictEqual(app().told(), [FINE, FINE])
      assert.deepStrictEqual([yield* shown, yield* inArchive], [['unread'], 1])

      yield* read(yield* newest)
      agent.answer = null
      agent.next = { says: BROKEN }
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual([yield* shown, yield* inArchive], [['unread', 'read'], 1])
      change('UPDATE set_aside SET isShown = 1')
      yield* read(yield* newest)
      agent.next = { says: FINE }
      yield* until('2026-12-23T11:01')
      assert.deepStrictEqual([yield* shown, yield* inArchive], [['unread'], 3])
    }),
  )
  run(
    'tells of news, and puts away the earlier report once it is read, but none with a message of the user’s',
    Effect.gen(function* () {
      const { agent, app, chats, newest, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      agent.next = { says: BROKEN }
      yield* until('2026-12-23T09:01')
      assert.deepStrictEqual(app().told(), [FINE, BROKEN])
      // The first one was never read.
      assert.deepStrictEqual(yield* shown, ['unread', 'unread'])
      for (const { id } of yield* chats) yield* read(id)
      agent.next = { says: FINE }
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual(yield* shown, ['unread'])
      const mine = yield* newest
      yield* app().threads.sendTurn(mine, 'thanks')
      yield* until('2026-12-23T10:10')
      yield* read(mine)
      agent.next = { says: BROKEN }
      yield* until('2026-12-23T11:01')
      assert.deepStrictEqual(yield* shown, ['unread', 'read'])
    }),
  )
  run(
    'keeps a chat that waits for an AWS sign-in, starts no other run meanwhile, and compares with what it says after that',
    Effect.gen(function* () {
      const { agent, app, folder, inArchive, read, chats, shown, until, wanted } = yield* play
      const signedIn = join(folder, '..', 'signed-in')
      const expired = 'Error loading SSO Token'
      const aws = `#!/bin/sh\n[ -e '${signedIn}' ] && exit 0\necho '${expired}' >&2\nexit 255\n`
      writeFileSync(join(folder, '..', 'bin', 'aws'), aws, { mode: 0o755 })
      const NO_AWS = 'I can’t look: AWS needs a sign-in.'
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      const looked = itemOf({ _tag: 'Command', command: 'aws s3 ls --profile prod', output: expired })
      agent.next = { says: NO_AWS, before: [looked] }
      yield* until('2026-12-23T10:30')
      assert.deepStrictEqual([app().told(), agent.turns], [[FINE, NO_AWS], 2])
      assert.deepStrictEqual(yield* shown, ['unread', 'unread'])

      agent.next = { says: BROKEN }
      writeFileSync(signedIn, '')
      yield* until('2026-12-23T10:45')
      assert.deepStrictEqual([app().told(), agent.turns], [[FINE, NO_AWS, BROKEN], 3])
      for (const { id } of yield* chats) yield* read(id)
      yield* until('2026-12-23T11:01')
      assert.deepStrictEqual([app().told().length, agent.turns, yield* inArchive], [3, 4, 1])
    }),
  )
  run(
    'leaves an earlier report that is pinned or in front of the user',
    Effect.gen(function* () {
      const { agent, app, chats, newest, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      const first = yield* newest
      yield* read(first)
      yield* app().threads.pin(first, true)
      agent.next = { says: BROKEN }
      yield* until('2026-12-23T09:01')
      const second = (yield* chats).find(({ id }) => id !== first)?.id ?? assert.fail()
      yield* app().threads.look([second], true)
      agent.next = { says: FINE }
      yield* until('2026-12-23T10:01')
      assert.strictEqual((yield* shown).length, 3)
      yield* app().threads.look([], true)
      yield* app().threads.pin(first, false)
      agent.next = { says: BROKEN }
      yield* until('2026-12-23T11:01')
      assert.deepStrictEqual(yield* shown, ['unread', 'unread'])
    }),
  )
  run(
    'brings back the dot of the chat that first said that it can’t look, until that is put away',
    Effect.gen(function* () {
      const { agent, app, newest, plan, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      agent.next = { says: NO_MAIL }
      yield* until('2026-12-23T08:01')
      const first = yield* newest
      yield* read(first)
      yield* until('2026-12-23T09:01')
      assert.deepStrictEqual(app().told(), [NO_MAIL])
      assert.deepStrictEqual(yield* shown, ['unread'])
      assert.strictEqual((yield* plan)?.last?.how._tag, 'Blind')
      yield* app().threads.archive(first, true)
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual([app().told(), yield* shown], [[NO_MAIL], []])
    }),
  )
  run(
    'counts an agent that is signed out as one that can’t look, and tells when it can',
    Effect.gen(function* () {
      const { agent, app, newest, plan, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      agent.next = 'signed out'
      yield* until('2026-12-23T08:01')
      assert.strictEqual(app().told().length, 1)
      yield* read(yield* newest)
      yield* until('2026-12-23T10:01')
      assert.strictEqual(app().told().length, 1)
      assert.deepStrictEqual(yield* shown, ['unread'])
      assert.strictEqual((yield* plan)?.last?.how._tag, 'Blind')
      assert.deepStrictEqual(agent.compared, [])
      agent.next = { fails: 'Something else.' }
      yield* until('2026-12-23T11:01')
      assert.strictEqual(app().told().length, 2)
      agent.next = { says: FINE }
      yield* until('2026-12-23T12:01')
      assert.strictEqual(app().told().at(-1), FINE)
      assert.strictEqual(app().told().length, 3)
    }),
  )
  run(
    'says once that it can’t start, as its folder is gone',
    Effect.gen(function* () {
      const { agent, app, folder, newest, plan, read, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      yield* read(yield* newest)
      renameSync(folder, `${folder} away`)
      yield* until('2026-12-23T09:01')
      assert.strictEqual(app().told().length, 2)
      assert.include(app().told()[1], 'could not start')
      yield* read(yield* newest)
      yield* until('2026-12-23T11:01')
      assert.deepStrictEqual([app().told().length, agent.turns], [2, 1])
      assert.deepStrictEqual(yield* shown, ['unread'])
      assert.strictEqual((yield* plan)?.last?.how._tag, 'Blind')
    }),
  )
  run(
    'leaves a run that the user has in front of them, or writes to while it is compared',
    Effect.gen(function* () {
      const { agent, app, chats, inArchive, pause, shown, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:59')
      const known = (yield* chats).map(({ id }) => id)
      const isCompared = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<string>()
      agent.answer = Effect.andThen(Deferred.succeed(isCompared, undefined), Deferred.await(answer))
      const next = Effect.gen(function* () {
        yield* TestClock.adjust('2 minutes')
        yield* Deferred.await(isCompared)
        return (yield* chats).find(({ id }) => !known.includes(id)) ?? assert.fail()
      })
      const second = yield* next
      assert.strictEqual(second.state._tag === 'Idle' && second.state.checking, true)
      yield* app().threads.look([second.id], true)
      yield* Deferred.succeed(answer, 'news: no\nblind: no')
      yield* until('2026-12-23T09:59')
      yield* app().threads.look([], true)
      assert.deepStrictEqual([yield* shown, yield* inArchive], [['read', 'unread'], 0])

      known.push(second.id)
      agent.answer = Effect.never
      yield* TestClock.adjust('2 minutes')
      while (agent.compared.length < 2) yield* pause
      const third = (yield* chats).find(({ id }) => !known.includes(id)) ?? assert.fail()
      yield* app().threads.sendTurn(third.id, 'and the other ones?')
      yield* until('2026-12-23T10:30')
      assert.strictEqual((yield* app().threads.findThread(third.id)).archived, false)
      assert.strictEqual(app().told().length, 2)
    }),
  )
  run(
    'compares the next one with a run that the user stopped the comparison of',
    Effect.gen(function* () {
      const { agent, app, chats, pause, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:59')
      const known = (yield* chats).map(({ id }) => id)
      agent.next = { says: BROKEN }
      agent.answer = Effect.never
      yield* TestClock.adjust('2 minutes')
      while (agent.compared.length < 1) yield* pause
      const { id: second } = (yield* chats).find(({ id }) => !known.includes(id)) ?? assert.fail()
      yield* app().threads.look([second], true)
      yield* app().care.StopCheck({ threadId: second })
      yield* app().threads.look([], true)
      agent.answer = null
      yield* until('2026-12-23T10:01')
      assert.strictEqual((yield* app().threads.findThread(second)).archived, false)
      assert.include(agent.compared.at(-1), BROKEN)
      assert.notInclude(agent.compared.at(-1), FINE)
      assert.deepStrictEqual(app().told(), [FINE])
    }),
  )
  run(
    'leaves one that goes on by itself once a limit is over, though the last one met that limit too',
    Effect.gen(function* () {
      const { agent, app, inArchive, until, wanted } = yield* play
      yield* app().preferences.set({ limits: { goOn: true, always: false } })
      yield* app().schedules.save({ ...wanted, when: { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' } })
      agent.next = { fails: 'Limit', resetsAt: at('2026-12-23T08:30') }
      yield* until('2026-12-23T08:10')
      agent.next = { says: FINE }
      yield* until('2026-12-23T09:00')
      agent.next = { fails: 'Limit', resetsAt: at('2026-12-24T08:30') }
      yield* until('2026-12-24T08:10')
      assert.strictEqual(yield* inArchive, 0)
      agent.next = { says: FINE }
      yield* until('2026-12-24T09:00')
      assert.strictEqual(agent.turns, 4)
    }),
  )
  run(
    'tells when it could not be compared',
    Effect.gen(function* () {
      const { agent, app, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      agent.answer = new ProviderError({ message: 'No.' })
      yield* until('2026-12-23T09:01')
      assert.deepStrictEqual(app().told(), [FINE, FINE])
      agent.answer = Effect.succeed('They are the same.')
      yield* until('2026-12-23T10:01')
      assert.strictEqual(app().told().length, 3)
    }),
  )
  run(
    'always tells of one that asked, changed files or threw them away, left something running or that the user started',
    Effect.gen(function* () {
      const { agent, app, settle, until, wanted, plan } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      const change = { path: 'a.ts', kind: 'update', diff: '' } as const
      agent.next = { says: FINE, before: [itemOf({ _tag: 'FileChange', changes: [change] })] }
      yield* until('2026-12-23T09:01')
      assert.strictEqual(app().told().length, 2)
      const lost = itemOf({ _tag: 'ThrownAway', command: 'git checkout .', paths: ['a.ts'] })
      agent.next = { says: FINE, before: [lost] }
      yield* until('2026-12-23T10:01')
      assert.strictEqual(app().told().length, 3)
      agent.next = { says: FINE, after: [{ _tag: 'BackgroundChanged', tasks: [{ id: 'a', name: 'pnpm dev' }] }] }
      yield* until('2026-12-23T11:01')
      assert.strictEqual(app().told().length, 4)
      agent.next = { says: FINE }
      yield* app().schedules.run((yield* plan)?.id ?? assert.fail())
      yield* settle
      assert.strictEqual(app().told().length, 5)
      assert.deepStrictEqual(agent.compared, [])
      yield* until('2026-12-23T12:01')
      assert.deepStrictEqual([app().told().length, agent.compared.length], [5, 1])
    }),
  )
  run(
    'tells once of a notice that each run gets, but always of what was held back',
    Effect.gen(function* () {
      const { agent, app, until, wanted } = yield* play
      const says = (text: string) => ({ says: FINE, before: [{ _tag: 'Notice', text } as const] })
      yield* app().schedules.save(wanted)
      agent.next = says('MCP server "mail" failed to start.')
      yield* until('2026-12-23T10:01')
      assert.strictEqual(app().told().length, 1)
      agent.next = says('MCP server "wiki" failed to start.')
      yield* until('2026-12-23T12:01')
      assert.strictEqual(app().told().length, 2)
      // Each run may add a line.
      agent.next = says('Agents don’t see the last 12 lines of this project’s memory. Tidy it up.')
      yield* until('2026-12-23T13:01')
      assert.strictEqual(app().told().length, 2)
      agent.next = says('Held back: git push')
      yield* until('2026-12-23T15:01')
      assert.strictEqual(app().told().length, 4)
    }),
  )
  run(
    'starts none while the last one waits, and only one after a night asleep',
    Effect.gen(function* () {
      const { agent, app, chats, settle, sleep, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      agent.next = 'asks'
      yield* until('2026-12-23T10:01')
      assert.strictEqual(agent.turns, 1)
      const { id } = (yield* chats)[0] ?? assert.fail()
      yield* app().threads.respond(id, ASKED, 'accept')
      agent.next = { fails: 'Limit', resetsAt: at('2026-12-23T12:30') }
      yield* until('2026-12-23T12:01')
      assert.strictEqual(agent.turns, 2)
      agent.next = { says: FINE }
      yield* until('2026-12-23T13:01')
      assert.strictEqual(agent.turns, 3)
      yield* sleep(18 * 3_600_000)
      yield* until('2026-12-24T07:30')
      yield* settle
      assert.strictEqual(agent.turns, 4)
      yield* until('2026-12-24T08:01')
      assert.strictEqual(agent.turns, 5)
    }),
  )
  run(
    'begins anew after a change, but not after a switch off and on, and goes on after a restart',
    Effect.gen(function* () {
      const { agent, app, plan, restart, until, wanted } = yield* play
      yield* app().schedules.save(wanted)
      yield* until('2026-12-23T08:01')
      const id = (yield* plan)?.id ?? assert.fail()
      yield* app().schedules.save({ ...wanted, id, on: false })
      yield* app().schedules.save({ ...wanted, id })
      yield* restart
      yield* until('2026-12-23T09:01')
      assert.deepStrictEqual([app().told(), agent.compared.length], [[], 1])
      yield* app().schedules.save({ ...wanted, id, message: 'Look at the backups again' })
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual([app().told(), agent.compared.length], [[FINE], 1])
    }),
  )
  run(
    'tells each time when it is to, as one from before does, which an older build can still read',
    Effect.gen(function* () {
      const { agent, app, folder, shown, until, wanted } = yield* play
      yield* app().schedules.save({ ...wanted, tellsEach: true })
      yield* until('2026-12-23T10:01')
      assert.deepStrictEqual(app().told(), [FINE, FINE, FINE])
      assert.deepStrictEqual([yield* shown, agent.compared], [['unread', 'unread', 'unread'], []])
      const db = new DatabaseSync(join(folder, '..', 'data.db'))
      const row = db.prepare('SELECT "when", every FROM schedules').get()
      assert.deepStrictEqual(JSON.parse(String(row?.when)), {
        ...{ _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '00:00' },
      })
      db.close()
    }),
  )
})
