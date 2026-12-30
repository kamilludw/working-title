import { assert, it } from '@effect/vitest'
import { busyChats } from '../src/backend/Announcements.ts'
import { trayOf } from '../src/main/tray.ts'
import { ApprovalId, type Retry, type Thread, ThreadId } from '../src/shared/domain.ts'
import { momentOf } from '../src/shared/obstacleText.ts'

const chat = (state: Thread['state'], over: Partial<Thread> = {}) =>
  ({ id: ThreadId.make('t'), title: 't', state, ...over }) as Thread
const trayFor = (threads: ReadonlyArray<Thread>, goesOnAt: number | null = null) =>
  trayOf(busyChats({ projects: [], threads }), goesOnAt)
const running = (retry: Retry) => chat({ _tag: 'Running', retry })
const asks = chat({ _tag: 'AwaitingApproval', since: 1, approvalId: ApprovalId.make('a') })

it('burns while a chat works, or while it isn’t known yet whether it goes on', () => {
  const failed = { _tag: 'Failed', reason: 'busy' } as const
  for (const thread of [
    chat({ _tag: 'Starting' }),
    chat({ _tag: 'Running' }),
    running({ _tag: 'Busy', attempt: 1, of: 9 }),
    chat({ _tag: 'Idle', checking: true }),
    chat({ _tag: 'Idle', checking: 'resting' }),
    chat({ ...failed, triesAgain: true }),
  ])
    assert.deepStrictEqual(trayFor([thread]), { waiting: 0, burns: true, tip: '1 working' })
  assert.deepStrictEqual(trayFor([chat(failed)]), { waiting: 0, burns: false, tip: 'Hearthside' })
})

it('doesn’t burn for a chat that waits, nor for what one left running', () => {
  const server = { background: [{ id: 'b', name: 'pnpm dev' }] }
  for (const thread of [
    chat({ _tag: 'Idle' }),
    chat({ _tag: 'Idle' }, server),
    running({ _tag: 'Limit', resetsAt: 1 }),
  ])
    assert.deepStrictEqual(trayFor([thread]), { waiting: 0, burns: false, tip: 'Hearthside' })
  const gone = chat({ _tag: 'Running', retry: { _tag: 'Offline' } }, { provider: 'local' })
  for (const thread of [asks, gone, chat({ _tag: 'Idle', asks: 1 })])
    assert.deepStrictEqual(trayFor([thread]), { waiting: 1, burns: false, tip: '1 needs you' })
})

it('counts a chat that asks and goes on once, as one that needs the user', () => {
  const aside = chat({ _tag: 'Running', asks: 1 })
  assert.deepStrictEqual(trayFor([aside]), { waiting: 1, burns: true, tip: '1 needs you' })
  assert.deepStrictEqual(trayFor([aside, asks, chat({ _tag: 'Running' })]), {
    waiting: 2,
    burns: true,
    tip: '2 need you · 1 working',
  })
})

it('says when a chat goes on only when nothing else is to be said', () => {
  const at = Date.now() + 3_600_000
  assert.strictEqual(trayFor([], at).tip, `Goes on at ${momentOf(at)}`)
  assert.strictEqual(trayFor([running({ _tag: 'Limit', resetsAt: at })], at).tip, `Goes on at ${momentOf(at)}`)
  assert.strictEqual(trayFor([asks], at).tip, '1 needs you')
  assert.strictEqual(trayFor([chat({ _tag: 'Running' })], at).tip, '1 working')
})
