import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Context, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { makeGitHub } from '../src/backend/github/handlers.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { activityOf } from '../src/backend/overview/activity.ts'
import { overviewHandlers } from '../src/backend/overview/handlers.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { cutOffIn, groupsOf, lineOf, queuedIn, startOf, togetherIn } from '../src/renderer/overview/groups.ts'
import { statusOf } from '../src/renderer/Sidebar.tsx'
import {
  AccountId,
  ApprovalId,
  type Item,
  type ItemContent,
  ItemId,
  ProjectId,
  QueuedId,
  type Thread,
  ThreadId,
  type ThreadState,
} from '../src/shared/domain.ts'
import { BUSY, limitText, momentOf, OFFLINE, signInEndText } from '../src/shared/obstacleText.ts'
import type { Activity } from '../src/shared/rpc/overview.ts'
import { checkIn, isLastWord } from '../src/shared/transcript.ts'
import { pretending } from './agents.ts'
import { checkRun, checksOf, FakeGh, rawPullRequest } from './fakeGh.ts'

const id = ThreadId.make('t')
const chat = { id, queue: [], handed: [] }
const running: ThreadState = { _tag: 'Running' }
const idle: ThreadState = { _tag: 'Idle' }
const waiting = (since: number): ThreadState => ({
  _tag: 'AwaitingApproval',
  since,
  approvalId: ApprovalId.make('a'),
})

describe('the dot of a chat in the sidebar', () => {
  it('says when a chat goes on only while it neither works nor needs the user', () => {
    const at = Date.now() + 3_600_000
    const queue = [{ id: QueuedId.make('q'), text: 'go on', images: [], at }]
    const labelOf = (state: ThreadState, provider = 'claude') =>
      statusOf({ archived: false, provider, queue, state, unread: null } as unknown as Thread)?.label
    const limited: ThreadState = {
      _tag: 'Failed',
      reason: 'Limit',
      obstacle: { _tag: 'Limit', limit: { period: '5 hours', model: null }, resetsAt: at },
    }
    for (const state of [idle, limited]) assert.strictEqual(labelOf(state), `Goes on at ${momentOf(at)}`)
    assert.strictEqual(labelOf(waiting(1)), 'Needs you')
    assert.strictEqual(labelOf({ _tag: 'Running', asks: 1 }), 'Needs you')
    assert.strictEqual(labelOf({ _tag: 'Running', retry: { _tag: 'Offline' } }, 'local'), 'Needs you')
    assert.strictEqual(labelOf(running), 'Working')
  })
})

it('a chat that rests before its next round is not being checked', () => {
  const thread = { ...chat, state: { _tag: 'Idle', checking: 'resting' }, unread: null } as unknown as Thread
  assert.strictEqual(statusOf(thread)?.label, 'Goes on soon')
  assert.strictEqual(lineOf({ thread, activity: undefined, since: null }, 0).line, 'Goes on soon…')
})

describe('what a chat does right now', () => {
  let at = 0
  const item = (content: ItemContent, status: Item['status'] = 'completed'): Item => ({
    id: ItemId.make(`${++at}`),
    status,
    content,
    at,
  })
  const asked = () => item({ _tag: 'UserMessage', text: 'Do it' })
  const said = (text: string) => item({ _tag: 'AgentMessage', text })
  const ran = (command: string) => item({ _tag: 'Command', command, output: 'lots' }, 'running')
  const lineOf = (state: ThreadState, ...items: ReadonlyArray<Item>) =>
    activityOf({ ...chat, state }, { items, approvals: [] }).line

  it('is the newest step of the turn', () => {
    assert.strictEqual(lineOf(running, asked(), said('First I look.'), ran('make\n  test')), 'make test')
    assert.strictEqual(lineOf(running, asked(), ran('ls'), item({ _tag: 'Reasoning', text: 'Hm' })), 'ls')
    assert.strictEqual(lineOf(running, asked(), ran('ls'), said('')), 'ls')
    // What was said in an earlier turn is no longer what it does.
    assert.strictEqual(lineOf(running, asked(), said('Done.'), asked()), '')
    const subagent = { _tag: 'Subagent', name: 'Count', prompt: '', steps: ['ls', 'wc'], result: '' } as const
    assert.strictEqual(lineOf(running, asked(), item(subagent, 'running')), 'Count: wc')
    const told = { _tag: 'Command', command: 'cd /w && make test', says: 'Run the tests', output: '' } as const
    assert.strictEqual(lineOf(running, asked(), item(told, 'running')), 'Run the tests')
    const change = { _tag: 'FileChange', changes: [{ path: 'a.ts', kind: 'update', diff: '' }] } as const
    assert.strictEqual(lineOf(running, asked(), item(change, 'running')), 'Change a.ts')
    assert.strictEqual(lineOf(running, asked(), item(change)), 'Changed a.ts')
  })
  it('is the step of its plan, when it has one', () => {
    const plan = item({
      _tag: 'Plan',
      steps: [
        { text: 'Read', status: 'completed' },
        { text: 'Fix the price', status: 'running' },
      ],
    })
    assert.strictEqual(lineOf(running, asked(), plan, ran('ls')), '2 of 2: Fix the price')
  })
  it('is how far its workflow is, whatever else it says or plans', () => {
    const content = {
      _tag: 'Workflow',
      name: 'review',
      task: 'w',
      phases: [
        {
          name: 'Review',
          failed: [{ name: 'auth', why: 'No model' }],
          running: [{ name: 'store', since: 5, now: 'ls' }],
          waiting: ['menu'],
          done: ['queue'],
          stopped: [],
        },
      ],
    } as const
    const plan = item({ _tag: 'Plan', steps: [{ text: 'Read', status: 'running' }] })
    const rest = [plan, said('I wait.')]
    assert.strictEqual(
      lineOf(running, asked(), item(content, 'running'), ...rest),
      'review: 1 of 4 done · 1 failed · Review',
    )
    assert.strictEqual(lineOf(running, asked(), item(content), ...rest), '1 of 1: Read')
  })
  it('is of the turn that the agent began by itself, since it woke', () => {
    const plan = item({ _tag: 'Plan', steps: [{ text: 'Wait for the build', status: 'running' }] })
    const before = [asked(), plan, said('I wait for the build.')]
    const wokenAt = at + 1
    const told = (state: ThreadState, ...items: ReadonlyArray<Item>) =>
      activityOf({ ...chat, state }, { items: [...before, ...items], approvals: [], wokenAt })
    assert.deepInclude(told(running), { line: '', startedAt: wokenAt })
    assert.deepInclude(told(running, ran('make test')), { line: 'make test', startedAt: wokenAt })
    const during = item({ _tag: 'UserMessage', text: 'Hurry', during: true })
    assert.deepInclude(told(running, during, ran('ls')), { line: 'ls', startedAt: wokenAt })
    assert.strictEqual(told(waiting(1), ran('curl')).line, 'Do it')
    assert.isNull(told(idle).startedAt)
    // One that the user began.
    const [first, ...rest] = [asked(), ran('ls')]
    assert.strictEqual(
      activityOf({ ...chat, state: running }, { items: [first, ...rest], approvals: [], wokenAt: null }).startedAt,
      first.at,
    )
  })
  it('is the last thing said when it is over, or why it failed', () => {
    const done = [asked(), said('Looking.\n\n**Done**, see `a.ts`.'), ran('ls')]
    const activity = activityOf({ ...chat, state: idle }, { items: done, approvals: [] })
    assert.deepInclude(activity, { line: 'Done, see a.ts.', failed: false, startedAt: null, at })
    const failure = item({ _tag: 'Notice', text: 'No network' }, 'failed')
    assert.deepInclude(activityOf({ ...chat, state: idle }, { items: [...done, failure], approvals: [] }), {
      line: 'No network',
      failed: true,
    })
    const notice = item({ _tag: 'Notice', text: 'Claude takes over' })
    assert.strictEqual(lineOf(idle, ...done, notice), 'Done, see a.ts.')
    const quit = item({ _tag: 'Notice', text: 'The app was quit', obstacle: { _tag: 'CutOff' } }, 'failed')
    assert.deepInclude(activityOf({ ...chat, state: idle }, { items: [...done, quit], approvals: [] }), {
      line: 'The app was quit',
      failed: false,
    })
  })
  it('is what the app had to tell, until the agent says something newer', () => {
    const news = item({ _tag: 'Notice', text: 'Pull request #12: it can be merged.', news: true })
    const told = [asked(), said('Pushed.'), news]
    assert.deepInclude(activityOf({ ...chat, state: idle }, { items: told, approvals: [] }), {
      line: 'Pull request #12: it can be merged.',
      failed: false,
    })
    assert.strictEqual(lineOf(idle, ...told, asked(), said('Merged.')), 'Merged.')
  })
  it('is of the turn that waits for an answer, or else what the user asked', () => {
    const asks = waiting(1)
    const before = [asked(), said('All 214 tests pass.')]
    assert.strictEqual(lineOf(asks, ...before, asked(), ran('make test')), 'Do it')
    assert.strictEqual(lineOf(asks, ...before, asked(), said('I need the net.'), ran('curl')), 'I need the net.')
    const errand = item({ _tag: 'UserMessage', text: 'The check failed: …', by: 'check' })
    assert.strictEqual(lineOf(asks, ...before, errand), 'Sent the failed check to the agent')
    const picture = item({ _tag: 'UserMessage', text: '' })
    assert.strictEqual(lineOf(asks, ...before, picture), '')
    const failure = item({ _tag: 'Notice', text: 'No network' }, 'failed')
    const activity = activityOf({ ...chat, state: asks }, { items: [...before, failure, asked()], approvals: [] })
    assert.deepInclude(activity, { line: 'Do it', failed: false })
    assert.strictEqual(lineOf(idle, ...before, asked()), 'All 214 tests pass.')
  })
  it('has what the agent asks as it goes on, beside what it said before', () => {
    const asks = [{ id: 'db', text: 'Which database?', options: [], many: false, open: true, secret: false }]
    const question = item({ _tag: 'AgentMessage', text: 'Which database?', asks })
    const waits: ThreadState = { _tag: 'Running', asks: 1 }
    const told = (state: ThreadState, ...items: ReadonlyArray<Item>) =>
      activityOf({ ...chat, state }, { items: [asked(), said('Before.'), asked(), ...items], approvals: [] })
    assert.deepInclude(told(waits, question, ran('ls')), { line: 'Do it', asking: [question] })
    assert.deepInclude(told(waits, said('I look.'), question), { line: 'I look.', asking: [question] })
    assert.deepInclude(told(running, question, asked(), ran('ls')), { line: 'ls', asking: [] })
    assert.deepStrictEqual(told(waiting(1), question).asking, [])
    assert.deepStrictEqual(told(idle, question).asking, [])
    // The turn is over, and the question still open.
    const open: ThreadState = { _tag: 'Idle', asks: 1 }
    assert.deepInclude(told(open, question, said('Answer when you like.')), {
      line: 'Answer when you like.',
      asking: [question],
      startedAt: null,
    })
    const check = item({ _tag: 'Check', command: 'pnpm test', output: 'no' }, 'failed')
    assert.deepInclude(told(open, question, check), { line: 'Check failed: pnpm test', failed: true })
  })
  it('is that the check failed, until something newer is said', () => {
    const check = (status: Item['status']) => item({ _tag: 'Check', command: 'pnpm test', output: 'no' }, status)
    const failed = [asked(), said('All good.'), check('failed')]
    const activity = activityOf({ ...chat, state: idle }, { items: failed, approvals: [] })
    assert.deepInclude(activity, { line: 'Check failed: pnpm test', failed: true })
    assert.strictEqual(lineOf(idle, ...failed, said('It was the network.')), 'It was the network.')
    // The next turn said nothing.
    assert.strictEqual(lineOf(idle, ...failed, asked(), check('completed')), 'All good.')
    for (const status of ['completed', 'running', 'interrupted'] as const)
      assert.strictEqual(lineOf(idle, asked(), said('All good.'), check(status)), 'All good.')
  })
})

describe('the overview', () => {
  const chat = (name: string, state: ThreadState, over: Partial<Thread> = {}) =>
    ({
      id: ThreadId.make(name),
      ...{ state, unread: null, archived: false, queue: [], background: [], timer: null },
      ...{ account: AccountId.make('claude'), providerThreadOf: AccountId.make('claude') },
      ...over,
    }) as Thread
  const cutOff: ThreadState = { _tag: 'Failed', reason: 'The app was quit.', obstacle: { _tag: 'CutOff' } }
  const unsent: ThreadState = { ...cutOff, obstacle: { _tag: 'CutOff', unsent: true } }
  const limited: ThreadState = {
    _tag: 'Failed',
    reason: 'You’ve hit your session limit.',
    obstacle: { _tag: 'Limit', limit: null, resetsAt: null },
  }
  const activity = (name: string, over: Partial<Activity>): [ThreadId, Activity] => [
    ThreadId.make(name),
    {
      threadId: ThreadId.make(name),
      line: '',
      failed: false,
      startedAt: null,
      at: null,
      approvals: [],
      asking: [],
      ...over,
    },
  ]

  it('has what needs the user first, and the longest wait at the top', () => {
    const groups = groupsOf(
      [
        chat('new', idle),
        chat('old', idle),
        chat('older', idle),
        chat('late question', waiting(9)),
        chat('question', waiting(3)),
        chat('open question', { _tag: 'Idle', asks: 5 }, { unread: 7 }),
        chat('young', running),
        chat('working', running),
        chat('without its model', { _tag: 'Running', retry: { _tag: 'Offline' } }, { provider: 'local' }),
        chat('making', idle),
        chat('being checked', { _tag: 'Idle', checking: true }),
        chat('read later', { _tag: 'Failed', reason: 'x' }, { unread: 4 }),
        chat('read first', idle, { unread: 8 }),
        chat('cut off', cutOff, { unread: 6 }),
        chat('cut off, seen', cutOff),
        chat('cut off, moved', cutOff, { account: AccountId.make('codex') }),
        chat('at its limit', limited),
        chat('at its limit, moved', limited, { account: AccountId.make('codex') }),
        chat('cut off before its first turn', unsent, { providerThreadOf: null }),
        chat('gone', waiting(1), { archived: true }),
      ],
      new Map([
        activity('young', { startedAt: 7 }),
        activity('working', { startedAt: 5 }),
        activity('older', { at: 1 }),
        activity('old', { at: 2 }),
        activity('cut off, seen', { at: 5 }),
        activity('cut off, moved', { at: 4.5 }),
        activity('at its limit', { at: 4 }),
        activity('at its limit, moved', { at: 3 }),
        activity('cut off before its first turn', { at: 3 }),
      ]),
      new Set([ThreadId.make('making')]),
    )
    assert.deepStrictEqual(
      groups.map(({ chats, name }) => [name, chats.map(({ since, thread }) => `${thread.id} ${since}`)]),
      [
        ['Needs you', ['question 3', 'open question 5', 'late question 9', 'without its model null']],
        [
          'Stopped',
          ['cut off 6', 'cut off, seen 5', 'cut off, moved 4.5', 'at its limit 4', 'cut off before its first turn 3'],
        ],
        ['Working', ['working 5', 'young 7', 'making null', 'being checked null']],
        ['Unread', ['read first 8', 'read later 4']],
        ['Earlier', ['at its limit, moved 3', 'old 2', 'older 1', 'new null']],
      ],
    )
  })
  it('starts at a question since the last visit, else where the user went, else at the top', () => {
    const groups = groupsOf(
      [chat('old question', waiting(3)), chat('question', waiting(7)), chat('later', waiting(9)), chat('idle', idle)],
      new Map(),
      new Set(),
    )
    const idleOne = ThreadId.make('idle')
    assert.strictEqual(startOf(groups, idleOne, { chosen: true, leftAt: 5 }), 'question')
    assert.strictEqual(startOf(groups, idleOne, { chosen: true, leftAt: 9 }), 'idle')
    assert.isNull(startOf(groups, idleOne, { chosen: false, leftAt: 9 }))
    assert.isNull(startOf([], null, { chosen: false, leftAt: 0 }))
  })
  it('says why a chat got no further, and in red only when something went wrong', () => {
    const lineFor = (state: ThreadState, now = 0, over: Partial<Activity> = {}) =>
      lineOf(
        { thread: chat('t', state, { provider: 'claude' }), activity: { ...activity('t', over)[1] }, since: null },
        now,
      )
    const resetsAt = Date.now()
    const limit = { _tag: 'Limit', limit: { period: '5 hours', model: null }, resetsAt } as const
    const limited: ThreadState = { _tag: 'Failed', reason: 'You’ve hit your session limit.', obstacle: limit }
    assert.deepStrictEqual(lineFor(limited), { line: limitText(limit, false), failed: false })
    assert.deepStrictEqual(lineFor(limited, 0, { line: 'No', failed: true }).failed, false)
    assert.deepStrictEqual(lineFor(limited, resetsAt + 60_000).line, limitText(limit, true))
    const goesOn = chat('t', limited, { queue: [{ id: QueuedId.make('q'), text: 'x', images: [], at: resetsAt }] })
    assert.strictEqual(
      lineOf({ thread: goesOn, activity: undefined, since: null }, 0).line,
      `Plan limit reached (5 hours). Goes on by itself at ${momentOf(resetsAt)}.`,
    )
    assert.deepStrictEqual(lineFor(cutOff, 0, { line: 'The app was quit.' }), {
      line: 'The app was quit.',
      failed: false,
    })
    const busy: ThreadState = { _tag: 'Failed', reason: 'API Error: 529 Overloaded.', obstacle: { _tag: 'Busy' } }
    assert.deepStrictEqual(lineFor(busy, 0, { line: 'API Error: 529', failed: true }), { line: BUSY, failed: false })
    const retrying: ThreadState = { _tag: 'Running', retry: { _tag: 'Offline' } }
    assert.strictEqual(lineFor(retrying).line, 'No connection, trying again')
    const local = { thread: chat('t', retrying, { provider: 'local' }), activity: undefined, since: null }
    assert.match(lineOf(local, 0).line, /^The local model doesn’t answer\. Start Ollama, LM Studio or Splash again/)
    const offline: ThreadState = { ...busy, obstacle: { _tag: 'Offline' } }
    assert.deepStrictEqual(lineFor(offline), { line: OFFLINE, failed: false })
    const expired: ThreadState = { _tag: 'Failed', reason: '401', obstacle: { _tag: 'SignedOut' } }
    assert.deepStrictEqual(lineFor(expired), { line: 'Claude’s sign-in no longer works.', failed: false })
    const broken: ThreadState = { _tag: 'Failed', reason: 'No network' }
    assert.deepStrictEqual(lineFor(broken), { line: 'No network', failed: true })
    assert.deepStrictEqual(lineFor(broken, 0, { line: 'Check failed', failed: true }).line, 'Check failed')
    assert.deepStrictEqual(lineFor(idle, 0, { line: 'Done.' }), { line: 'Done.', failed: false })
  })
  it('says what waits in a queue until the user sends it, but not what goes by itself', () => {
    const message = (text: string, at?: number) => ({
      ...{ id: QueuedId.make(text), text, images: [] },
      ...(at !== undefined && { at }),
    })
    const queue = [message('\nThen write\na file'), message('b')]
    assert.strictEqual(queuedIn(chat('t', idle, { queue })), '2 messages wait: Then write')
    assert.strictEqual(queuedIn(chat('t', idle, { queue: [message('b')] })), 'Waiting: b')
    assert.strictEqual(queuedIn(chat('t', idle, { queue: [message('')] })), 'Waiting: images')
    for (const none of [
      chat('t', idle),
      chat('t', running, { queue }),
      chat('t', idle, { queue, archived: true }),
      chat('t', limited, { queue: [message('x', 1), ...queue] }),
    ])
      assert.isNull(queuedIn(none))

    const lineFor = (state: ThreadState, queue: Thread['queue']) =>
      lineOf({ thread: chat('t', state, { queue }), activity: activity('t', { line: 'Quit.' })[1], since: null }, 0)
        .line
    assert.strictEqual(lineFor(cutOff, queue), 'Quit. · 2 messages wait')
    assert.strictEqual(lineFor(cutOff, queue.slice(1)), 'Quit. · A message waits')
    assert.strictEqual(lineFor(limited, queue), 'Plan limit reached. · 2 messages wait')
    assert.notInclude(lineFor(limited, [message('x', 1), ...queue]), 'wait')
    assert.strictEqual(lineFor(idle, queue), 'Quit.')
  })
  it('says when an agent wakes itself, until that has come', () => {
    const at = Date.now()
    const lineFor = (state: ThreadState, timer: Thread['timer'], line = 'I look again later.') =>
      lineOf({ thread: chat('t', state, { timer }), activity: activity('t', { line })[1], since: null }, at - 1).line
    assert.strictEqual(lineFor(idle, { at }), `I look again later. · Wakes itself at ${momentOf(at)}`)
    assert.strictEqual(lineFor(idle, { at: null }), 'I look again later. · Wakes itself later')
    assert.strictEqual(lineFor(idle, { at: null }, ''), 'Wakes itself later')
    assert.strictEqual(lineFor(idle, { at: at - 1 }), 'I look again later.')
    assert.strictEqual(lineFor(running, { at }), 'I look again later.')
  })
  it('says what its agent left running, once it is idle', () => {
    const background = [
      { id: 'a', name: 'Run all tests\nand more' },
      { id: 'b', name: 'pnpm dev' },
    ]
    const lineFor = (state: ThreadState) =>
      lineOf(
        { thread: chat('t', state, { background }), activity: activity('t', { line: 'Fixed.' })[1], since: null },
        0,
      ).line
    assert.strictEqual(lineFor(idle), 'Fixed. · Still running: Run all tests, pnpm dev')
    assert.strictEqual(lineFor(running), 'Fixed.')
  })
  it('says when a plan limit ends, as far as that is known', () => {
    const resetsAt = Date.now()
    const limit = { period: 'Week', model: 'Opus' } as const
    assert.strictEqual(limitText({ limit: null, resetsAt: null }, false), 'Plan limit reached.')
    assert.strictEqual(limitText({ limit, resetsAt: null }, false), 'Plan limit reached (Week · Opus).')
    assert.strictEqual(limitText({ limit: null, resetsAt }, false), `Plan limit reached. Resets ${momentOf(resetsAt)}.`)
    assert.strictEqual(
      limitText({ limit, resetsAt }, true),
      `Plan limit reached (Week · Opus). It was reset at ${momentOf(resetsAt)}.`,
    )
  })
  it('says when Claude’s sign-in may end before something, from three days before its date', () => {
    const DAY = 24 * 3_600_000
    const endsAt = Date.now() + 10 * DAY
    const signedIn = { _tag: 'SignedIn', as: null } as const
    const line = `Claude’s sign-in may end before that, by ${momentOf(endsAt)} at the latest.`
    assert.isNull(signInEndText({ ...signedIn, endsAt }, endsAt - 4 * DAY))
    assert.strictEqual(signInEndText({ ...signedIn, endsAt }, endsAt - 2 * DAY), line)
    assert.strictEqual(signInEndText({ ...signedIn, endsAt }, endsAt + DAY), line)
    for (const status of [null, signedIn, { _tag: 'SignedOut', command: null } as const])
      assert.isNull(signInEndText(status, endsAt + DAY))
  })
  it('lets chats go on together that the newest quit or crash cut off, but not one alone', () => {
    const at = (rest: object = {}): ThreadState => ({ ...cutOff, obstacle: { _tag: 'CutOff', at: 1, ...rest } })
    const together = (...threads: ReadonlyArray<Thread>) =>
      cutOffIn(
        threads.map((thread) => ({ thread, activity: undefined, since: null })),
        (id) => id === 'kept going',
      ).map(({ id }) => id)
    const others = [chat('older', cutOff), chat('kept going', at()), chat('limit', limited)]
    assert.deepStrictEqual(together(chat('one', at()), chat('two', at({ unsent: true })), ...others), ['one', 'two'])
    assert.deepStrictEqual(together(chat('one', at()), ...others), [])
  })
  it('lets chats go on together that one limit stopped, but not those that wait for its end', () => {
    const at = (resetsAt: number | null): ThreadState => ({
      ...limited,
      obstacle: { _tag: 'Limit', limit: null, resetsAt },
    })
    const codex = AccountId.make('codex')
    const other = { account: codex, providerThreadOf: codex }
    const timed = { queue: [{ id: QueuedId.make('q'), text: 'x', images: [], at: 1 }] }
    const together = (...threads: ReadonlyArray<Thread>) =>
      togetherIn(
        threads.map((thread) => ({
          thread: { ...thread, queue: thread.queue ?? [] },
          activity: undefined,
          since: null,
        })),
      ).map(({ resetsAt, threads }) => [resetsAt, ...threads.map(({ id }) => id)])
    const noon = 60_000_000
    assert.deepStrictEqual(
      together(
        chat('one', at(noon)),
        chat('two', at(noon + 400)),
        chat('timed', at(noon), timed),
        chat('other account', at(noon), other),
        chat('later', at(noon + 600_000)),
        chat('unknown', at(null)),
        chat('unknown too', at(null)),
        chat('moved on', at(noon), { account: codex }),
        chat('cut off', cutOff),
      ),
      [[noon, 'one', 'two']],
    )
    assert.deepStrictEqual(together(chat('one', at(noon)), chat('timed', at(noon), timed)), [])
    const queue = timed.queue.map((message) => ({ ...message, by: 'signIn' as const, signIn: 'prod' }))
    const signIn = chat('sign-in', at(noon), { queue })
    assert.deepStrictEqual(together(chat('one', at(noon)), signIn), [[noon, 'one', 'sign-in']])
    const { line } = lineOf({ thread: signIn, activity: undefined, since: null }, 0)
    assert.strictEqual(line, limitText({ limit: null, resetsAt: noon }, false))
  })
  it('leaves out what is empty', () => {
    assert.deepStrictEqual(groupsOf([], new Map(), new Set()), [])
  })
})

describe('asked of the backend', () => {
  let dir: string
  let folder: string
  let gh: FakeGh
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'overview-')))
    folder = join(dir, 'shop')
    mkdirSync(folder)
    gh = new FakeGh(join(dir, 'bin'))
    git('init', '-qb', 'main')
    git('config', 'user.name', 'T')
    git('config', 'user.email', 't@example.com')
    git('config', 'commit.gpgsign', 'false')
    writeFileSync(join(folder, 'README.md'), 'First\n')
    git('add', '.')
    git('commit', '-qm', 'First')
    git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const execLayer = () =>
    Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ ...process.env, PATH: gh.path } as Env))))
  const launch = () =>
    Layer.build(
      Layer.fresh(
        Threads.layer.pipe(
          Layer.provide(pretending(dir)),
          Layer.provideMerge(execLayer()),
          Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
        ),
      ),
    )

  it.live('tells what chats do, and after a restart what they said last', () =>
    Effect.gen(function* () {
      const chat = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* launch()
          const threads = Context.get(context, Threads)
          const overview = yield* overviewHandlers.pipe(Effect.provide(context))
          const { id: projectId } = yield* threads.addProject(folder)
          const { id } = yield* threads.createThread(projectId)
          const until = (is: (activity: Activity) => boolean) =>
            overview.WatchActivity().pipe(
              Stream.flatMap((all) => Stream.fromIterable(all)),
              Stream.filter(is),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
              Effect.timeout('30 seconds'),
            )
          assert.strictEqual((yield* until(() => true)).line, '')
          const asking = yield* Effect.forkChild(until(({ approvals }) => approvals.length > 0))
          yield* threads.sendTurn(id, 'approve it')
          const { approvals } = yield* Fiber.join(asking)
          assert.strictEqual(approvals[0]?.id, 'approval-1')
          yield* threads.respond(id, approvals[0]?.id ?? ApprovalId.make(''), 'accept')
          const done = yield* until(({ line }) => line === 'You chose accept')
          assert.isNotNull(done.at)
          const waker = yield* threads.createThread(projectId)
          const wokenAt = Effect.map(threads.peek(waker.id), (now) => now?.wokenAt)
          yield* threads.sendTurn(waker.id, 'wake a.txt')
          yield* until(({ line, startedAt }) => line === 'For now.' && startedAt === null)
          assert.isNull(yield* wokenAt)
          const before = Date.now()
          yield* threads.stopTask(waker.id, 'build')
          yield* until(({ line, startedAt }) => line === 'Woke up.' && startedAt === null)
          assert.isAtLeast((yield* wokenAt) ?? 0, before)
          yield* threads.sendTurn(waker.id, 'hello')
          assert.isNull(yield* wokenAt)
          rmSync(join(folder, 'a.txt'))
          const failing = yield* threads.createThread(projectId)
          const check = (name: string, status: Item['status']): Item => ({
            id: ItemId.make(name),
            status,
            content: { _tag: 'Check', command: 'pnpm test', output: '' },
          })
          yield* threads.putItem(failing.id, check('first', 'failed'))
          const passing = yield* threads.createThread(projectId)
          yield* threads.putItem(passing.id, check('second', 'failed'))
          yield* threads.putItem(passing.id, check('third', 'completed'))
          return { id, projectId, at: done.at, failing: failing.id, passing: passing.id }
        }),
      )
      const context = yield* launch()
      const overview = yield* overviewHandlers.pipe(Effect.provide(context))
      const all = Option.getOrThrow(yield* Stream.runHead(overview.WatchActivity()))
      const [again, failing, passing] = [chat.id, chat.failing, chat.passing].map((id) =>
        all.find(({ threadId }) => threadId === id),
      )
      assert.deepInclude(failing, { line: 'Check failed: pnpm test', failed: true })
      assert.deepInclude(passing, { line: '', failed: false })
      assert.deepInclude(again, { threadId: chat.id, line: 'You chose accept', approvals: [] })
      // Reading it didn't load the chat.
      assert.isNull(yield* Context.get(context, Threads).peek(chat.id))
      assert.isBelow(Math.abs((again?.at ?? 0) - (chat.at ?? 0)), 1_000)

      const place = { projectId: chat.projectId, threadId: chat.id }
      assert.deepStrictEqual(yield* overview.ReadDiffTotals({ place }), { files: 0, lines: null })
      writeFileSync(join(folder, 'README.md'), 'One\nTwo\n')
      writeFileSync(join(folder, 'new.md'), 'New\n')
      assert.deepStrictEqual(yield* overview.ReadDiffTotals({ place }), { files: 2, lines: { added: 3, removed: 1 } })
    }).pipe(Effect.scoped),
  )

  it.live('makes the chat of a pull request unread once that turns green, red or merged', () =>
    Effect.gen(function* () {
      git('checkout', '-qb', 'basket')
      const checks = (conclusion: string | null) => ({ commits: checksOf([checkRun('unit', conclusion)]) })
      const start = Effect.gen(function* () {
        const context = yield* launch()
        const threads = Context.get(context, Threads)
        const overview = yield* overviewHandlers.pipe(Effect.provide(context))
        const { id: projectId } = yield* threads.addProject(folder)
        const chats = Effect.map(Stream.runHead(threads.workspace), (it) => Option.getOrThrow(it).threads)
        const unread = Effect.map(chats, (all) => all.filter(({ unread }) => unread !== null).map(({ id }) => id))
        /** The project's folder has no chat of its own in the question. */
        const see = (pullRequest: ReturnType<typeof rawPullRequest>) => {
          gh.set({ pullRequests: [pullRequest] })
          return Effect.andThen(
            overview.ReadBranchPullRequests({ places: [{ projectId, threadId: null }] }),
            Effect.andThen(unread, (ids) => Effect.as(threads.look(ids, true), ids)),
          ).pipe(Effect.tap(() => threads.look([], true)))
        }
        const say = Effect.fnUntraced(function* (id: ThreadId, text: string) {
          yield* threads.look([id], true)
          yield* threads.sendTurn(id, text)
          const isDone = Stream.filter(threads.workspace, ({ threads }) =>
            threads.some((it) => it.id === id && it.state._tag === (text === 'wait' ? 'Running' : 'Idle')),
          )
          yield* Stream.runHead(isDone)
          yield* threads.look([], true)
        })
        return { overview, projectId, say, see, threads, unread }
      })
      const id = yield* Effect.scoped(
        Effect.gen(function* () {
          const { overview, projectId, say, see, threads, unread } = yield* start
          const [older, newer] = [yield* threads.createThread(projectId), yield* threads.createThread(projectId)]
          yield* threads.createThread(projectId)
          yield* say(older.id, 'hello')
          yield* say(newer.id, 'hello')
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('FAILURE'))), [], 'first sight')
          assert.deepStrictEqual(yield* see(rawPullRequest(checks(null))), [], 'they run')
          assert.deepStrictEqual(yield* see(rawPullRequest({ ...checks('SUCCESS'), mergeable: 'UNKNOWN' })), [])
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('SUCCESS'))), [newer.id], 'green')
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('SUCCESS'))), [], 'the same')
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('FAILURE'))), [newer.id], 'red')
          // Open, but behind another app until they come back to it.
          yield* threads.look([newer.id], true)
          yield* threads.look([], false)
          gh.set({ pullRequests: [rawPullRequest(checks('SUCCESS'))] })
          yield* overview.ReadBranchPullRequests({ places: [{ projectId, threadId: null }] })
          assert.deepStrictEqual(yield* unread, [newer.id], 'behind another app')
          yield* threads.look([newer.id], false)
          assert.deepStrictEqual(yield* unread, [], 'in front again')
          yield* threads.look([], true)
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('FAILURE'))), [newer.id], 'red again')
          yield* threads.look([older.id], true)
          assert.deepStrictEqual(yield* see(rawPullRequest(checks('SUCCESS'))), [], 'seen beside another chat')
          assert.deepStrictEqual(yield* see(rawPullRequest({ number: 13, ...checks('FAILURE') })), [], 'another one')
          yield* say(newer.id, 'wait')
          assert.deepStrictEqual(yield* see(rawPullRequest({ number: 13, ...checks('SUCCESS') })), [], 'at work')
          yield* threads.interrupt(newer.id)
          return newer.id
        }),
      )
      const { see, threads } = yield* start
      // How it was stopped is read by now.
      yield* threads.look([id], true)
      yield* threads.look([], true)
      assert.deepStrictEqual(yield* see(rawPullRequest({ number: 13, ...checks('SUCCESS') })), [])
      assert.deepStrictEqual(yield* see(rawPullRequest({ number: 13, state: 'MERGED' })), [id])
      assert.deepStrictEqual(yield* see(rawPullRequest({ number: 13, state: 'MERGED' })), [])
    }).pipe(Effect.scoped),
  )

  it.live('finds the same last word in the database as in a chat that is open', () =>
    Effect.gen(function* () {
      const context = yield* launch()
      const [store, threads] = [Context.get(context, Store), Context.get(context, Threads)]
      const { id } = yield* threads.createThread((yield* threads.addProject(folder)).id)
      const contents: ReadonlyArray<readonly [ItemContent, Item['status']]> = [
        [{ _tag: 'UserMessage', text: 'Do it' }, 'completed'],
        [{ _tag: 'AgentMessage', text: 'Done.' }, 'completed'],
        [{ _tag: 'Proposal', text: 'A plan' }, 'completed'],
        [{ _tag: 'Command', command: 'ls', output: '' }, 'failed'],
        [{ _tag: 'Notice', text: 'Claude takes over' }, 'completed'],
        [{ _tag: 'Notice', text: 'No network' }, 'failed'],
        [{ _tag: 'Notice', text: 'It can be merged.', news: true }, 'completed'],
        [{ _tag: 'Check', command: 'pnpm test', output: '' }, 'failed'],
        [{ _tag: 'Check', command: 'pnpm test', output: '' }, 'completed'],
        [{ _tag: 'BugSearch', find: null }, 'completed'],
        [{ _tag: 'BugSearch', find: { line: 'x', should: 'x', why: 'x', changes: [] } }, 'completed'],
      ]
      const items: Array<Item> = []
      // Each after each, as a check only counts until the next message or check.
      for (const [content, status] of contents.flatMap((first) => contents.flatMap((second) => [first, second]))) {
        const item: Item = { id: ItemId.make(`${items.length}`), status, content }
        items.push(item)
        yield* store.saveItems(id, [item])
        const check = checkIn(items)
        const expected = items.findLast((it) => isLastWord(it, check))
        assert.deepStrictEqual((yield* store.lastWord(id))[0]?.id, expected?.id, `after ${items.length}`)
      }
    }).pipe(Effect.scoped),
  )

  const projectId = ProjectId.make('p')
  const wanted = (...branches: ReadonlyArray<string>) => branches.map((branch) => ({ projectId, cwd: folder, branch }))
  const ask = (branches: Parameters<ReturnType<typeof makeGitHub>['ofBranches']>[0]) =>
    makeGitHub().ofBranches(branches).pipe(Effect.provide(execLayer()))

  it.live('finds the pull requests of all branches with one question', () =>
    Effect.gen(function* () {
      const old = git('rev-parse', 'HEAD')
      git('checkout', '-qb', 'went-on')
      git('commit', '-q', '--allow-empty', '-m', 'More')
      git('config', 'branch.pr-20.merge', 'refs/pull/20/head')
      gh.set({
        pullRequests: [
          rawPullRequest({ commits: checksOf([checkRun('unit', 'FAILURE')]), reviewDecision: 'CHANGES_REQUESTED' }),
          rawPullRequest({
            number: 14,
            headRefName: 'prices',
            isDraft: true,
            reviewDecision: 'REVIEW_REQUIRED',
            commits: checksOf([checkRun('a', null)]),
          }),
          rawPullRequest({ number: 15, headRefName: 'forked', headRepository: { nameWithOwner: 'mallory/shop' } }),
          rawPullRequest({ number: 16, headRefName: 'went-on', state: 'MERGED', headRefOid: old }),
          rawPullRequest({ number: 20, headRefName: 'patch-1', headRepository: { nameWithOwner: 'ben/shop' } }),
        ],
      })
      const { found, problems } = yield* ask(wanted('basket', 'prices', 'basket', 'forked', 'went-on', 'none', 'pr-20'))
      assert.deepStrictEqual(
        found.map(({ branch, checks, number, review, state }) => [branch, number, state, checks, review]),
        [
          ['basket', 12, 'open', 'failing', 'changesRequested'],
          ['prices', 14, 'draft', 'running', 'required'],
          ['pr-20', 20, 'open', null, null],
        ],
      )
      assert.deepStrictEqual(problems, [])
      assert.strictEqual(gh.calls().filter(({ args }) => args.includes('graphql')).length, 1)
    }),
  )
  it.live('says why there is no answer, unless there is no GitHub', () =>
    Effect.gen(function* () {
      gh.set({ fail: { code: 1, stderr: 'gh: Bad credentials (HTTP 401)' } })
      assert.strictEqual((yield* Effect.flip(ask(wanted('basket')))).reason, 'signedOut')
      git('remote', 'remove', 'origin')
      assert.deepStrictEqual(yield* ask(wanted('basket')), { found: [], problems: [] })
    }),
  )
})
