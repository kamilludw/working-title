import { assert, describe, it } from '@effect/vitest'
import { type Going, minding, nextRound, roundsIn, wasShort } from '../src/backend/care/rounds.ts'
import {
  AccountId,
  type Errand,
  type Item,
  type ItemContent,
  ItemId,
  type Thread,
  type ThreadState,
  UNSET,
} from '../src/shared/domain.ts'
import { keepGoingIn } from '../src/shared/keepGoing.ts'

const HOUR = 3_600_000
const MINUTE = 60_000
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime()
const evening = at(28, 23, 10)

describe('the words that keep an agent going', () => {
  const until = (text: string, now = evening) => keepGoingIn(text, now)?.until
  it('take the next such time', () => {
    for (const text of [
      'I’m off to bed. Go through roadmap.md, keep going until 10 am',
      'Keep going until 10',
      'keep going until 10:00, then stop',
      'Do the list and keep going till 10 o’clock.',
      'Go through roadmap.md and work until 10',
      'Please continue with roadmap.md until 10.',
      'Don’t stop until 10',
      'Keep going until tomorrow at 10',
      'I want you to keep going until 10 in the morning',
      'Work on the basket until 10 tomorrow',
    ])
      assert.strictEqual(until(text), at(29, 10), text)
    assert.strictEqual(until('Keep going until 10', at(28, 9)), at(28, 10))
    assert.strictEqual(until('Keep going until 10', at(28, 10)), at(29, 10))
    assert.strictEqual(until('Keep going until 10 pm', at(28, 9)), at(28, 22))
    assert.strictEqual(until('Keep going until 8 tonight', at(28, 9)), at(28, 20))
    assert.strictEqual(until('Keep going until 6.30'), at(29, 6, 30))
    assert.strictEqual(until('Keep going until 12 am', at(28, 9)), at(29, 0))
    assert.strictEqual(until('Keep going until noon'), at(29, 12))
    assert.strictEqual(until('Keep going until midnight'), at(29, 0))
  })
  it('take a time with more words after it', () => {
    for (const text of [
      'keep going until 10 tomorrow morning',
      'keep going until 10am please',
      'keep going until 10 please',
      'keep going until 10 am UK time',
      'keep going until 10 UK time',
      'keep going until 10:00 or so',
      'keep going until 10 a.m. in case I am late',
      'keep going until 10 if you can',
      'keep going until 10 o’clock my time',
    ])
      assert.strictEqual(until(text), at(29, 10), text)
    assert.strictEqual(until('keep going until noon please'), at(29, 12))
    assert.strictEqual(until('keep going until 8 tomorrow evening'), at(29, 20))
    assert.strictEqual(until('keep going until 8 this evening', at(28, 9)), at(28, 20))
    for (const text of [
      'keep going until 10 apples are left',
      'keep going until 10 am on Friday',
      'don’t stop until 10.50 is the price',
      'keep going until 100',
    ])
      assert.deepStrictEqual(keepGoingIn(text, evening), { until: null }, text)
  })
  it('take tonight as the night that comes', () => {
    const late = at(28, 22)
    assert.strictEqual(until('work until 12 tonight', late), at(29, 0))
    assert.strictEqual(until('work until 12:30 tonight', late), at(29, 0, 30))
    assert.strictEqual(until('work until 2 tonight', late), at(29, 2))
    assert.strictEqual(until('work until 11 tonight', late), at(28, 23))
  })
  it('take a length of time', () => {
    assert.strictEqual(until('Work for two hours'), evening + 2 * HOUR)
    assert.strictEqual(until('keep going for twelve hours'), evening + 12 * HOUR)
    assert.strictEqual(until('keep going for half an hour'), evening + 30 * MINUTE)
    assert.strictEqual(until('Work for 5 hours'), evening + 5 * HOUR)
    assert.strictEqual(until('Keep going for the next 1.5 hours'), evening + 1.5 * HOUR)
    assert.strictEqual(until('continue for an hour'), evening + HOUR)
    assert.strictEqual(until('Continue with the docs for 90 minutes'), evening + 90 * MINUTE)
  })
  it('need no time where they are plain', () => {
    for (const text of [
      'Go through roadmap.md, keep going',
      'Don’t stop until all of it is done',
      'do not stop until 10 tests pass',
      'Keep going until 25:00',
      'keep going until 10%',
      'Keep going. The timeout runs until 10',
    ])
      assert.deepStrictEqual(keepGoingIn(text, evening), { until: null }, text)
  })
  it('are not found in anything else', () => {
    for (const text of [
      'The timeout runs until 10',
      'Continue',
      'Work on the basket',
      'Continue with the job that runs until 10',
      'Work on the timer. It runs for 5 hours',
      'The spinner should keep going',
      'Don’t keep going',
      'Why does the loop never keep going until 10?',
      'The button says “keep going until 10”',
      'Rename "Keep going"',
      'Explain `keep going`',
      '```\nkeep going until 10\n```',
      '> keep going until 10\nWhat does that mean?',
      'I work until 10',
      '/btw keep going until 10?\nKeep going.',
      '! echo a; keep going until 10',
      '',
    ])
      assert.isNull(keepGoingIn(text, evening), text)
  })
})

let made = 0
const item = (content: ItemContent, status: Item['status'] = 'completed', at = 100): Item => ({
  id: ItemId.make(`${made++}`),
  status,
  content,
  at,
})
const asked = (by?: Errand, at?: number) => item({ _tag: 'UserMessage', text: 'x', ...(by && { by }) }, 'completed', at)
const said = (text: string) => item({ _tag: 'AgentMessage', text })
const ran = () => item({ _tag: 'Command', command: 'ls', output: '' })
const failed = () => item({ _tag: 'Notice', text: 'No.' }, 'failed')
const going = (rest: Partial<Going> = {}): Going => ({
  since: 0,
  until: 10 * HOUR,
  isGiven: true,
  hasWaited: false,
  empty: 0,
  tries: 0,
  next: { _tag: 'AfterTurn' },
  ...rest,
})
const mine = { account: AccountId.make('claude'), settings: UNSET }
const idle = (rest: Partial<Pick<Thread, 'account' | 'background' | 'settings' | 'state' | 'timer'>> = {}) => ({
  ...mine,
  background: [],
  timer: null,
  state: { _tag: 'Idle' } as ThreadState,
  ...rest,
})
const server = { background: [{ id: 'a', name: 'pnpm dev' }] }
const stoppedBy = (obstacle: NonNullable<Extract<ThreadState, { _tag: 'Failed' }>['obstacle']>) =>
  idle({ state: { _tag: 'Failed', reason: 'x', obstacle } })
const limited = (resetsAt: number | null) => stoppedBy({ _tag: 'Limit', limit: null, resetsAt })

describe('the next round', () => {
  const step = (
    now: number,
    { chat = idle(), isEmpty = false, items = [asked(), said('One is done.')], ...rest } = {} as {
      readonly chat?: ReturnType<typeof idle>
      readonly isEmpty?: boolean
      readonly items?: ReadonlyArray<Item>
    } & Partial<Going>,
  ) => nextRound(going(rest), chat, items, isEmpty, now)

  it('goes after each turn until nothing is left or the time is over', () => {
    assert.deepStrictEqual(step(HOUR), { _tag: 'Send', going: going() })
    for (const text of ['Nothing left.', '**Nothing left.**\n\nThe licence is open.', '“Nothing left.”'])
      assert.deepStrictEqual(step(HOUR, { items: [asked('keepGoing'), said(text)] }), { _tag: 'End', why: 'done' })
    for (const text of ['Nothing left to say about a.ts. Next is b.ts.', 'One is done.\nNothing left.'])
      assert.strictEqual(step(HOUR, { items: [asked('keepGoing'), said(text)] })._tag, 'Send')
    assert.deepStrictEqual(step(10 * HOUR), { _tag: 'End', why: 'time' })
    // What was said before the switch was on is about something else.
    assert.strictEqual(step(HOUR, { since: 200, items: [asked('keepGoing'), said('Nothing left.')] })._tag, 'Send')
  })
  it('waits once for what the agent left running, and again when it had nothing else to do', () => {
    const wait = going({ hasWaited: true, next: { _tag: 'OnceQuiet', at: HOUR + 15 * MINUTE } })
    assert.deepStrictEqual(step(HOUR, { chat: idle(server) }), { _tag: 'Wait', going: wait })
    assert.deepStrictEqual(step(HOUR, { chat: idle({ timer: { at: 9 * HOUR } }) }), { _tag: 'Wait', going: wait })
    assert.strictEqual(step(HOUR, { chat: idle({ timer: { at: HOUR } }) })._tag, 'Send')
    assert.strictEqual(step(HOUR, { chat: idle(server), hasWaited: true })._tag, 'Send')
    assert.deepStrictEqual(step(HOUR, { chat: idle(server), hasWaited: true, isEmpty: true, empty: 1 }), {
      _tag: 'Wait',
      going: wait,
    })
    const waiting = { hasWaited: true, next: wait.next }
    assert.strictEqual(step(HOUR + MINUTE, { ...waiting, chat: idle(server) })._tag, 'Stay')
    assert.strictEqual(step(HOUR + 15 * MINUTE, { ...waiting, chat: idle(server) })._tag, 'Send')
    // Its end may wake the agent.
    const soon = { _tag: 'At', at: HOUR + MINUTE + 10_000 } as const
    assert.deepStrictEqual(step(HOUR + MINUTE, waiting), { _tag: 'Wait', going: going({ ...waiting, next: soon }) })
    assert.strictEqual(step(HOUR + MINUTE, { next: soon })._tag, 'Stay')
    assert.strictEqual(step(soon.at, { next: soon })._tag, 'Send')
    assert.deepStrictEqual(step(10 * HOUR, { ...waiting, chat: idle(server) }), { _tag: 'End', why: 'time' })
  })
  it('ends after two empty ones in a row', () => {
    assert.deepStrictEqual(step(HOUR, { isEmpty: true }), { _tag: 'Send', going: going({ empty: 1 }) })
    assert.deepStrictEqual(step(HOUR, { isEmpty: true, empty: 1 }), { _tag: 'End', why: 'empty' })
    assert.deepStrictEqual(step(HOUR, { empty: 1 }), { _tag: 'Send', going: going() })
  })
  it('comes later and later while the service has trouble, or after a sleep', () => {
    for (const obstacle of [{ _tag: 'Busy' }, { _tag: 'Offline' }, { _tag: 'CutOff' }] as const)
      for (const [tries, minutes] of [5, 10, 20, 30, 30].entries())
        assert.deepStrictEqual(step(HOUR, { chat: stoppedBy(obstacle), tries }), {
          _tag: 'Wait',
          going: going({ tries: tries + 1, next: { _tag: 'At', at: HOUR + minutes * MINUTE } }),
        })
    assert.deepStrictEqual(step(HOUR, { tries: 3 }), { _tag: 'Send', going: going() })
  })
  it('comes when a limit is over, unless that is too late', () => {
    assert.deepStrictEqual(step(HOUR, { chat: limited(3 * HOUR) }), {
      _tag: 'Wait',
      going: going({ tries: 1, next: { _tag: 'At', at: 3 * HOUR + MINUTE } }),
    })
    for (const resetsAt of [null, 10 * HOUR])
      assert.deepStrictEqual(step(HOUR, { chat: limited(resetsAt) }), { _tag: 'End', why: 'limit' })
    assert.strictEqual(step(HOUR, { until: 90 * HOUR, chat: limited(14 * HOUR) })._tag, 'End')
  })
  it('is the last above 90% of the week, unless that was so from the start', () => {
    const used = (percent: number) => ({ period: 'Week', model: null, percent, resetsAt: 50 * HOUR })
    const spares = going({ week: { _tag: 'Spares' } })
    assert.deepStrictEqual(minding(going(), used(90), mine), spares)
    assert.deepStrictEqual(minding(spares, used(90), mine), spares)
    const last = going({ week: { _tag: 'Last', used: used(91), of: { account: mine.account, model: null } } })
    assert.deepStrictEqual(minding(spares, used(91), mine), last)
    assert.deepStrictEqual(minding(last, used(92), mine), last)
    const spends = going({ week: { _tag: 'Spends' } })
    for (const before of [going(), spends]) assert.deepStrictEqual(minding(before, used(91), mine), spends)
    for (const before of [going(), spares, last]) assert.strictEqual(minding(before, null, mine), before)
    // Its week began anew.
    assert.deepStrictEqual(minding(spends, used(2), mine), spares)
  })
  it('is none after the last, but a message still goes', () => {
    const week = { _tag: 'Last', used: { period: 'Week', model: null, percent: 91, resetsAt: null } } as const
    assert.deepStrictEqual(step(HOUR, { week }), { _tag: 'End', why: 'week' })
    assert.deepStrictEqual(step(HOUR, { week, items: [asked('keepGoing'), said('Nothing left.')] }), {
      _tag: 'End',
      why: 'week',
    })
    const queued = nextRound(going({ week }), idle(), [asked()], false, HOUR, false, true)
    assert.deepStrictEqual(queued, { _tag: 'Send', going: going({ week }) })
    // It never came to its end.
    assert.strictEqual(step(HOUR, { week, chat: stoppedBy({ _tag: 'Busy' }) })._tag, 'Wait')
  })
  it('goes on after the last with another account or model, as that week is not the one that ran out', () => {
    const used = { period: 'Week', model: 'Opus', percent: 91, resetsAt: null }
    const week = { _tag: 'Last', used, of: { account: mine.account, model: null } } as const
    assert.deepStrictEqual(step(HOUR, { week }), { _tag: 'End', why: 'week' })
    for (const chat of [idle({ account: AccountId.make('codex') }), idle({ settings: { ...UNSET, model: 'sonnet' } })])
      assert.deepStrictEqual(step(HOUR, { week, chat }), { _tag: 'Send', going: going({ week: { _tag: 'Spares' } }) })
  })
  it('doesn’t come after any other failure', () => {
    for (const chat of [stoppedBy({ _tag: 'SignedOut' }), idle({ state: { _tag: 'Failed', reason: 'x' } })])
      assert.deepStrictEqual(step(HOUR, { chat }), { _tag: 'End', why: 'failed' })
  })
})

describe('a round', () => {
  it('is short with three steps at most and no changed file', () => {
    assert.isTrue(wasShort([asked(), asked('keepGoing'), ran(), ran(), ran(), said('Hm.')], 0))
    assert.isFalse(wasShort([asked('keepGoing'), ran(), ran(), ran(), ran()], 0))
    assert.isFalse(wasShort([asked('keepGoing'), item({ _tag: 'FileChange', changes: [] })], 0))
    const helper = item({ _tag: 'Subagent', name: '', prompt: '', steps: ['a', 'b', 'c'], result: '' })
    assert.isFalse(wasShort([asked('keepGoing'), helper], 0))
    const phase = { name: null, failed: [], running: [], waiting: [], done: ['a', 'b', 'c'], stopped: [] }
    assert.isFalse(wasShort([asked('keepGoing'), item({ _tag: 'Workflow', name: '', phases: [phase] })], 0))
    // The user's own message is no round, nor is a check that failed.
    assert.isFalse(wasShort([asked('keepGoing'), asked()], 0))
    assert.isFalse(wasShort([asked('keepGoing'), asked('check')], 0))
    assert.isFalse(wasShort([asked('keepGoing')], 200))
  })
  it('counts once the agent got somewhere with it', () => {
    const all = [asked(), asked('keepGoing', 50), asked('keepGoing'), failed(), asked('keepGoing'), said('Done.')]
    assert.strictEqual(roundsIn(all, 100), 1)
    assert.strictEqual(roundsIn(all, 0), 2)
  })
})
