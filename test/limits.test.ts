import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk/core'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Effect, Exit, Layer, Option, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Accounts } from '../src/backend/Accounts.ts'
import { Continuations } from '../src/backend/Continuations.ts'
import { makeConversation } from '../src/backend/claude/translate.ts'
import { tokensUsed, translateNotification } from '../src/backend/codex/translate.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import {
  AccountId,
  type Errand,
  ImageId,
  type Item,
  type ItemContent,
  ItemId,
  type PlanUse,
  ProjectId,
  QueuedId,
  type Retry,
  type Thread,
  ThreadId,
  type ThreadState,
  UNSET,
  type UsageLimit,
} from '../src/shared/domain.ts'
import {
  continuesAt,
  GO_ON,
  isLifted,
  isOver,
  liftedIn,
  limitNear,
  limitReached,
  mayGoOnAlone,
  obstacleIn,
  takeOver,
  unsentIn,
  type Waits,
  weekOf,
} from '../src/shared/limits.ts'
import { progressOf } from '../src/shared/obstacleText.ts'
import { isTakenUp } from '../src/shared/schedule.ts'
import { dayOf, lastDays, totalOf, usedSince } from '../src/shared/usage.ts'
import { pretending } from './agents.ts'
import { asBefore } from './oldDatabase.ts'
import { sleepingMac } from './sleeping.ts'

const HOUR = 3_600_000
const limit = (percent: number, rest: Partial<UsageLimit> = {}): UsageLimit => ({
  period: 'Week',
  model: null,
  percent,
  resetsAt: null,
  ...rest,
})
let made = 0
const item = (content: ItemContent, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(`i${made++}`),
  status,
  content,
})
const said = (text: string) => item({ _tag: 'UserMessage', text })

describe('what Claude says about a failed turn', () => {
  const message = (value: object) =>
    ({ parent_tool_use_id: null, session_id: 's', uuid: 'u', ...value }) as unknown as SDKMessage
  const state = (value: string) => message({ type: 'system', subtype: 'session_state_changed', state: value })
  const limits = (rate_limit_info: object) => message({ type: 'rate_limit_event', rate_limit_info })
  const failed = (error: string, text = 'Boom', rest: object = {}) => [
    state('running'),
    message({ type: 'assistant', error, message: { id: 'm', content: [{ type: 'text', text }] } }),
    message({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'api_error',
      result: text,
      ...rest,
    }),
    state('idle'),
  ]
  const obstacle = (...messages: ReadonlyArray<SDKMessage>) => {
    const conversation = makeConversation('s', [], '/home/plans')
    const end = messages.flatMap((it) => conversation.receive(it)).at(-1)
    return end?._tag === 'TurnEnded' ? end.failure?.obstacle : 'no end'
  }
  const resetsAt = Math.floor(Date.now() / 1000) + 3600

  it('names the limit and when it resets, also in later turns', () => {
    const rejected = limits({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt })
    const model = { period: 'Week', model: 'Opus' }
    const expected = { _tag: 'Limit', limit: model, resetsAt: resetsAt * 1000 } as const
    assert.deepEqual(obstacle(rejected, ...failed('rate_limit')), expected)
    assert.deepEqual(obstacle(rejected, ...failed('rate_limit'), ...failed('rate_limit')), expected)
  })
  it('does not take a busy service for a limit of the plan', () => {
    const allowed = limits({ status: 'allowed', rateLimitType: 'five_hour', resetsAt })
    const text = 'Server is temporarily limiting requests (not your usage limit)'
    assert.deepEqual(obstacle(allowed, ...failed('rate_limit', text)), { _tag: 'Busy' })
    assert.deepEqual(obstacle(...failed('overloaded')), { _tag: 'Busy' })
    assert.deepEqual(obstacle(...failed('unknown', 'x', { api_error_status: 503 })), { _tag: 'Busy' })
    // As without a network.
    const offline = { api_error_status: null, api_error: 'connection_failed' }
    assert.deepEqual(obstacle(...failed('unknown', 'Connection refused', offline)), { _tag: 'Offline' })
  })
  it('does not blame the service for a sleep of the Mac', () => {
    const cutOff = { _tag: 'CutOff' } as const
    assert.deepEqual(obstacle(...failed('server_error', 'Your computer went to sleep mid-response')), cutOff)
    const offline = { api_error_status: null, api_error: 'connection_failed' }
    const text = 'Connection lost while your computer was asleep'
    assert.deepEqual(obstacle(...failed('unknown', text, offline)), cutOff)
  })
  it('takes a refusal without a limit or a time for a busy service, unless the text names a limit', () => {
    const bare = limits({ status: 'rejected', isUsingOverage: false })
    const text = 'Server is temporarily limiting requests (not your usage limit)'
    assert.deepEqual(obstacle(bare, ...failed('rate_limit', text)), { _tag: 'Busy' })
    const unknown = { _tag: 'Limit', limit: null, resetsAt: null } as const
    assert.deepEqual(obstacle(bare, ...failed('rate_limit', "You've hit your weekly limit")), unknown)
    const named = limits({ status: 'rejected', rateLimitType: 'five_hour' })
    const fiveHours = { _tag: 'Limit', limit: { period: '5 hours', model: null }, resetsAt: null } as const
    assert.deepEqual(obstacle(named, ...failed('rate_limit')), fiveHours)
    // Of an earlier turn.
    const old = limits({ status: 'rejected', rateLimitType: 'five_hour', resetsAt })
    assert.deepEqual(obstacle(old, ...failed('rate_limit', text)), { _tag: 'Busy' })
  })
  it('does not blame a used up plan while extra usage pays', () => {
    const paid = limits({ status: 'rejected', rateLimitType: 'five_hour', resetsAt, isUsingOverage: true })
    assert.deepEqual(obstacle(paid, ...failed('rate_limit', 'Too many requests')), { _tag: 'Busy' })
  })
  it('goes by the newest error: not by one that Claude got over', () => {
    const [start, busy] = failed('overloaded')
    const answer = message({ type: 'assistant', message: { id: 'n', content: [{ type: 'text', text: 'Fine again' }] } })
    const end = message({ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['Too many turns'] })
    assert.isUndefined(obstacle(...[start, busy, answer, end, state('idle')].filter((it) => it !== undefined)))
  })
  it('knows a limit by its text when nothing else tells', () => {
    const unknown = { _tag: 'Limit', limit: null, resetsAt: null } as const
    assert.deepEqual(obstacle(...failed('rate_limit', "You've hit your weekly limit")), unknown)
  })
  it('still knows that a turn failed when Claude gives the reason in a way that can’t be read', () => {
    const conversation = makeConversation('s', [], '/home/plans')
    const result = { subtype: 'error_during_execution', result: undefined }
    const end = (rest: object) =>
      failed('rate_limit', 'x', { ...result, ...rest })
        .flatMap((it) => conversation.receive(it))
        .at(-1)
    const failure = { reason: 'Claude stopped without saying why. Try again.', obstacle: { _tag: 'Busy' } } as const
    for (const rest of [{}, { errors: null }, { errors: { text: 'new' } }, { errors: [], terminal_reason: { id: 1 } }])
      assert.deepEqual(end(rest), { _tag: 'TurnEnded', failure })
    assert.deepEqual(end({ subtype: 'success', result: { text: 'new' } }), { _tag: 'TurnEnded', failure })
  })
  it('says that the login no longer works, but not for what a new one doesn’t cure', () => {
    assert.deepEqual(obstacle(...failed('authentication_failed', 'x', { api_error_status: 401 })), {
      _tag: 'SignedOut',
    })
    for (const other of ['oauth_org_not_allowed', 'billing_error', 'account_on_hold'])
      assert.isUndefined(obstacle(...failed(other, 'x', { api_error_status: 403 })))
  })
  it('leaves other errors alone, also after a busy turn', () => {
    assert.isUndefined(obstacle(...failed('overloaded'), ...failed('invalid_request')))
  })

  const tokens = (isResumed: boolean, ...results: ReadonlyArray<object>) => {
    const conversation = makeConversation('s', [], '/home/plans', isResumed)
    return results
      .flatMap((it) => conversation.receive(message({ type: 'result', subtype: 'success', is_error: false, ...it })))
      .filter((event) => event._tag === 'TokensUsed')
  }
  it('counts the tokens of every model', () => {
    const use = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 30, cacheCreationInputTokens: 4 }
    const result = { modelUsage: { big: use, small: use }, total_cost_usd: 0.5 }
    const total = { input: 10, cached: 60, output: 4, cost: 0.5 }
    assert.deepEqual(tokens(false, result, { modelUsage: {}, total_cost_usd: 0 }), [
      { _tag: 'TokensUsed', conversation: 's', total, first: total },
    ])
    assert.deepEqual(tokens(true, result), [{ _tag: 'TokensUsed', conversation: 's', total, first: null }])
  })
})

describe('an agent that tries again by itself', () => {
  it('tells what Claude waits for, but not of a first try that takes a moment', () => {
    const retry = (rest: object) => {
      const failed = {
        attempt: 3,
        max_retries: 10,
        retry_delay_ms: 600,
        error_status: 529,
        error: 'overloaded',
        ...rest,
      }
      const message = { type: 'system', subtype: 'api_retry', session_id: 's', uuid: 'u', ...failed }
      return makeConversation('s', [], '/home/plans').receive(message as unknown as SDKMessage)
    }
    const told = (retry: Retry) => [{ _tag: 'Retrying', retry }] as const
    assert.deepEqual(retry({}), told({ _tag: 'Busy', attempt: 3, of: 10 }))
    assert.deepEqual(retry({ attempt: 1 }), [])
    assert.deepEqual(retry({ attempt: 1, retry_delay_ms: 5_000 }), told({ _tag: 'Busy', attempt: 1, of: 10 }))
    assert.deepEqual(retry({ error_status: null, error: 'unknown' }), told({ _tag: 'Offline' }))
    // It was reached, but said nothing.
    const silent = { attempt: 1, max_retries: 1, error_status: null, no_response: { waited_ms: 1, retry_wait_ms: 1 } }
    assert.deepEqual(retry(silent), told({ _tag: 'Busy', attempt: 1, of: 1 }))
    const waits = { attempt: 1, error_status: 429, usage_limit: { resets_at: 1_800_000_000 } }
    assert.deepEqual(retry(waits), told({ _tag: 'Limit', resetsAt: 1_800_000_000_000 }))
  })
  it('tells when Claude got through, as a long tool call says nothing itself', () => {
    const conversation = makeConversation('s', [], '/home/plans')
    const receive = (message: object) =>
      conversation.receive({ session_id: 's', uuid: 'u', ...message } as unknown as SDKMessage)
    const start = {
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: 'm' } },
    }
    assert.deepEqual(receive(start), [])
    receive({
      type: 'system',
      subtype: 'api_retry',
      attempt: 3,
      max_retries: 10,
      retry_delay_ms: 600,
      error_status: 529,
    })
    assert.deepEqual(receive(start), [{ _tag: 'Retrying', retry: null }])
    assert.deepEqual(receive(start), [])
  })
  it('tells while either agent shortens the chat', () => {
    const conversation = makeConversation('s', [], '/home/plans')
    const status = (rest: object) =>
      conversation.receive({
        type: 'system',
        subtype: 'status',
        session_id: 's',
        uuid: 'u',
        ...rest,
      } as unknown as SDKMessage)
    const retry = { _tag: 'Shortening' } as const
    const shortening = { _tag: 'Retrying', retry } as const
    assert.deepEqual(status({ status: 'requesting' }), [])
    assert.deepEqual(status({ status: 'compacting' }), [shortening])
    // Another setting can change meanwhile.
    assert.deepEqual(status({ status: null, permissionMode: 'plan' }), [])
    for (const compact_result of ['success', 'failed'])
      assert.deepEqual(status({ status: null, compact_result }), [{ _tag: 'Retrying', retry: null }])
    const item = { type: 'contextCompaction', id: 'c' }
    assert.deepEqual(translateNotification('item/started', { turnId: '1', item }), shortening)
    assert.strictEqual(progressOf('claude', { _tag: 'Running', retry }), 'Shortening the chat…')
    const until = new Date().setHours(14, 20)
    assert.match(progressOf('codex', { _tag: 'Running', retry: { _tag: 'Resting', until } }), /^Resting until .*14:20$/)
  })
  it('tells what Codex waits for, unless it gave up', () => {
    const retry = (message: string, httpStatusCode: number | null, willRetry = true, additionalDetails = '') => {
      const error = { message, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode } }, additionalDetails }
      return translateNotification('error', { error, willRetry })
    }
    assert.deepEqual(retry('Reconnecting... 2/5', 503), {
      _tag: 'Retrying',
      retry: { _tag: 'Busy', attempt: 2, of: 5 },
    })
    assert.isNull(retry('Reconnecting... 1/5', 503))
    assert.isNull(retry('Boom', 503, false))
    const offline = { _tag: 'Retrying', retry: { _tag: 'Offline' } } as const
    assert.deepEqual(retry('Reconnecting... waiting for network', null), offline)
    assert.deepEqual(retry('Reconnecting... 2/5', null, true, 'Connection failed: error sending request'), offline)
    // It was reached: no status either when a reply breaks off, or with a 500.
    for (const details of ['stream disconnected before completion: x', 'We’re currently experiencing high demand']) {
      const busy = { _tag: 'Retrying', retry: { _tag: 'Busy', attempt: 2, of: 5 } } as const
      assert.deepEqual(retry('Reconnecting... 2/5', null, true, details), busy)
    }
  })
})

describe('what Codex says about a failed turn', () => {
  const obstacle = (codexErrorInfo: unknown, message = 'Boom') => {
    const params = { turn: { status: 'failed', error: { message, codexErrorInfo } } }
    const end = translateNotification('turn/completed', params)
    return end?._tag === 'TurnEnded' ? end.failure?.obstacle : 'no end'
  }
  it('tells a used up plan from a service that is busy', () => {
    assert.deepEqual(obstacle('usageLimitExceeded'), { _tag: 'Limit', limit: null, resetsAt: null })
    assert.deepEqual(obstacle('serverOverloaded'), { _tag: 'Busy' })
    assert.deepEqual(obstacle({ responseStreamDisconnected: { httpStatusCode: 502 } }), { _tag: 'Busy' })
    assert.deepEqual(obstacle('unauthorized'), { _tag: 'SignedOut' })
    for (const other of ['badRequest', { somethingNew: {} }, null, undefined]) assert.isUndefined(obstacle(other))
  })
  it('takes a reply that kept breaking off for a temporary problem', () => {
    const text = 'stream disconnected before completion: stream closed before response.completed'
    assert.deepEqual(obstacle('other', text), { _tag: 'Busy' })
    assert.isUndefined(obstacle('other'))
    assert.isUndefined(obstacle('badRequest', text))
  })
  it('counts what came from the cache once', () => {
    const [last, total] = [10, 100].map((n) => ({ inputTokens: 5 * n, cachedInputTokens: 4 * n, outputTokens: n }))
    const params = { threadId: 't', tokenUsage: { last, total } }
    assert.deepEqual(tokensUsed('thread/tokenUsage/updated', params, false), {
      _tag: 'TokensUsed',
      conversation: 't',
      total: { input: 100, cached: 400, output: 100, cost: null },
      first: { input: 10, cached: 40, output: 10, cost: null },
    })
  })
})

it('ends the turn also when Codex says how in a way that can’t be read', () => {
  const failed = { threadId: 't', turn: { id: '1', status: 'failed', error: { text: 'new' } } }
  for (const params of [failed, { threadId: 't' }])
    assert.deepEqual(translateNotification('turn/completed', params), {
      _tag: 'TurnEnded',
      failure: { reason: 'The turn ended, but Hearthside could not read how.' },
    })
})

describe('limits', () => {
  it('that are reached: the one over last, those of a model only without a general one', () => {
    const [first, last] = [limit(100, { period: '5 hours', resetsAt: 1 }), limit(100, { resetsAt: 2 })]
    const model = limit(100, { model: 'Fable', resetsAt: 3 })
    assert.strictEqual(limitReached([first, model, last, limit(99)], 0), last)
    assert.strictEqual(limitReached([model, limit(99)], 0), model)
    assert.isNull(limitReached([limit(99)], 0))
  })
  it('that are reached: not those that are over, for which a minute is added', () => {
    const [first, last] = [limit(100, { period: '5 hours', resetsAt: HOUR }), limit(100, { resetsAt: 2 * HOUR })]
    assert.strictEqual(limitReached([first], continuesAt(HOUR) - 1), first)
    assert.isNull(limitReached([first], continuesAt(HOUR)))
    assert.strictEqual(limitReached([first, last], continuesAt(HOUR)), last)
    const model = limit(100, { model: 'Fable' })
    assert.strictEqual(limitReached([first, model], continuesAt(HOUR)), model)
  })
  it('that are near: only those that count for the model and are not over', () => {
    assert.isNull(limitNear([limit(90), limit(95, { model: 'Fable' }), limit(99, { resetsAt: 5 })], 'Opus 5.6', 10))
    const model = limit(95, { model: 'Opus' })
    assert.strictEqual(limitNear([limit(93, { resetsAt: 20 }), model], 'Opus 5.6', 10), model)
  })
  it('that are of the week: the fullest for the model that lasts long enough, never one of hours', () => {
    const [hours, week] = [limit(99, { period: '5 hours', resetsAt: null }), limit(60, { resetsAt: 50 * HOUR })]
    const fable = limit(95, { model: 'Fable', resetsAt: 11 * HOUR })
    assert.strictEqual(weekOf([hours, week, fable], 'Opus 5.6', 0), week)
    assert.strictEqual(weekOf([hours, week, fable], null, 0), week)
    assert.strictEqual(weekOf([hours, week, fable], 'Fable 6', 0), fable)
    assert.strictEqual(weekOf([hours, week, fable], 'Fable 6', 12 * HOUR), week)
    assert.isNull(weekOf([hours], null, 0))
  })
  it('are over from the moment of their reset on, if that is known', () => {
    const at = (now: number) => isOver(limit(80, { resetsAt: HOUR }), now)
    assert.deepEqual([at(HOUR - 1), at(HOUR), at(HOUR + 1)], [false, true, true])
    assert.isFalse(isOver(limit(80), HOUR))
  })
  it('matter until there is a newer message', () => {
    const busy = item({ _tag: 'Notice', text: 'x', obstacle: { _tag: 'Busy' } }, 'failed')
    assert.deepEqual(obstacleIn([said('a'), busy, item({ _tag: 'Notice', text: 'Restored' })]), { _tag: 'Busy' })
    assert.isNull(obstacleIn([said('a'), busy, said('b')]))
    assert.isNull(obstacleIn([said('a'), busy, said('b'), item({ _tag: 'Notice', text: 'other' }, 'failed')]))
  })
  it('leave a message that never reached the agent to be sent again', () => {
    const image = ImageId.make(`${'0'.repeat(36)}.png`)
    const failed = item({ _tag: 'Notice', text: 'The agent could not start.' }, 'failed')
    const lost = item({ _tag: 'UserMessage', text: 'a', images: [image] }, 'failed')
    const message = { text: 'a', images: [image] }
    assert.deepEqual(unsentIn([said('b'), lost, failed]), message)
    assert.deepEqual(unsentIn([lost, failed, item({ _tag: 'Notice', text: 'Restored' })]), message)
    assert.isNull(unsentIn([said('a'), failed]), 'the agent had it')
    const stopped = item({ _tag: 'UserMessage', text: 'a' }, 'interrupted')
    assert.isNull(unsentIn([stopped, failed]), 'the user stopped it, and then a worktree failed')
    assert.isNull(unsentIn([failed]), 'only a worktree failed')
    assert.isNull(unsentIn([lost, failed, said('b')]), 'there is a newer one')
    const busy = item({ _tag: 'Notice', text: 'x', obstacle: { _tag: 'Busy' } }, 'failed')
    assert.isNull(unsentIn([lost, busy]), 'that has a card of its own')
    const quit = item({ _tag: 'Notice', text: 'x', obstacle: { _tag: 'CutOff' } }, 'failed')
    assert.deepEqual(unsentIn([lost, quit]), message, 'the app was quit before the agent had it')
    const byApp = (by: Errand) => unsentIn([item({ _tag: 'UserMessage', text: 'a', by }, 'failed'), failed])
    assert.deepEqual(byApp('followUp'), { text: 'a', images: [], by: 'followUp' })
    for (const by of ['check', 'pullRequest'] as const) assert.isNull(byApp(by), 'that would be old by now')
  })
  it('make another agent go on, with the messages themselves when nothing was done', () => {
    const answered = [said('a'), item({ _tag: 'AgentMessage', text: 'b' }), said('c')]
    assert.deepEqual(takeOver(answered), GO_ON)
    assert.deepEqual(takeOver([said('a'), said(GO_ON.text), said('a')]), { text: 'a', images: [] })
  })
  it('make another agent take over the line of a list that failed', () => {
    const list = { id: 'l', at: 0, line: 'a' }
    const line = item({ _tag: 'UserMessage', text: 'a', list })
    assert.deepEqual(takeOver([line]), { text: 'a', images: [], list })
    assert.deepEqual(takeOver([said('hm'), line]), { text: 'hm\n\na', images: [], list })
    assert.deepEqual(takeOver([line, said('b')]), { text: 'a\n\nb', images: [] }, 'they want more than the line')
  })
})

describe('usage', () => {
  const use = (n: number, cost: number | null = null) => ({ input: n, cached: n, output: n, cost })
  it('is what a total grew by, or all of it when the agent began again', () => {
    assert.deepEqual(usedSince(use(3, 1), use(5, 1.5)), use(2, 0.5))
    assert.deepEqual(usedSince(use(3, 1), use(2, 0.2)), use(2, 0.2))
  })
  it('has a cost only when one of its parts has', () => {
    assert.deepEqual(totalOf([use(1), use(2, 0.5)]), use(3, 0.5))
    assert.isNull(totalOf([use(1)]).cost)
  })
  it('goes by the days of the calendar, also when the clocks change', () => {
    const days = lastDays(new Date(2027, 3, 5, 0, 30), 30).map(dayOf)
    assert.deepEqual([days.length, days[0], days[29], new Set(days).size], [30, '2027-03-07', '2027-04-05', 30])
  })
})

const layerOn = (
  dir: string,
  store = Store.layer(join(dir, 'data.db')),
  changed = (agents: ReturnType<typeof pretending>) => agents,
) =>
  Continuations.pipe(
    Layer.provideMerge(Threads.layer),
    Layer.provideMerge(Preferences.layer),
    Layer.provide(changed(pretending(dir))),
    Layer.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
    Layer.provideMerge(store),
    Layer.fresh,
  )
const temporary = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'limits-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
const threadOf = Effect.fnUntraced(function* (id: ThreadId) {
  const workspace = Option.getOrThrow(yield* Stream.runHead((yield* Threads).workspace))
  return workspace.threads.find((thread) => thread.id === id)
})
const until = Effect.fnUntraced(function* (id: ThreadId, tag: ThreadState['_tag']) {
  yield* (yield* Threads).workspace.pipe(
    Stream.takeUntil(({ threads }) => threads.find((thread) => thread.id === id)?.state._tag === tag),
    Stream.runDrain,
  )
})
const start = Effect.fnUntraced(function* (dir: string, text: string) {
  const threads = yield* Threads
  const project = yield* threads.addProject(dir)
  const { id } = yield* threads.createThread(project.id)
  yield* threads.configureThread(id, AccountId.make('claude'), UNSET)
  yield* threads.sendTurn(id, text)
  return id
})

describe('going on after a limit', () => {
  it.effect('waits in the queue, also after a restart, until the limit is over', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      const id = yield* Effect.gen(function* () {
        const threads = yield* Threads
        const id = yield* start(dir, 'limit 3600')
        yield* until(id, 'Failed')
        const { state } = (yield* threadOf(id)) ?? {}
        const obstacle = state?._tag === 'Failed' ? state.obstacle : undefined
        assert.strictEqual(obstacle?._tag, 'Limit')
        yield* threads.continueAfterLimit(id)
        // Twice is still one message.
        yield* threads.continueAfterLimit(id)
        const queue = (yield* threadOf(id))?.queue ?? []
        assert.deepEqual(
          queue.map(({ at, text }) => [text, at]),
          [[GO_ON.text, continuesAt(obstacle?._tag === 'Limit' ? (obstacle.resetsAt ?? 0) : 0)]],
        )
        return id
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* Effect.gen(function* () {
        yield* TestClock.adjust(HOUR)
        assert.strictEqual((yield* threadOf(id))?.queue.length, 1)
        yield* TestClock.adjust('2 minutes')
        // The clock of the test doesn't wait for the files that are read first.
        yield* (yield* Threads).workspace.pipe(
          Stream.takeUntil(({ threads }) => threads.find((thread) => thread.id === id)?.queue.length === 0),
          Stream.runDrain,
        )
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('is not lost to a command that the user runs meanwhile, whose end is told after it', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const id = yield* start(dir, 'limit 3600')
        yield* until(id, 'Failed')
        yield* threads.continueAfterLimit(id)
        const ran = { command: 'git status', code: 0 }
        yield* threads.tellRan(id, { text: 'It succeeded.', images: [], ran }, yield* threads.haltsOf(id))
        const queue = Effect.map(threadOf(id), (thread) => (thread?.queue ?? []).map(({ text }) => text))
        assert.deepStrictEqual(yield* queue, [GO_ON.text, 'It succeeded.'])
        yield* TestClock.adjust('62 minutes')
        yield* threads.workspace.pipe(
          Stream.takeUntil(({ threads: [thread] }) => thread?.queue.length === 0),
          Stream.runDrain,
        )
        yield* until(id, 'Idle')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('does not hold back how a command ended once the limit is over, or is about another account', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const late = yield* start(dir, `limit ${-13 * 3600}`)
        const away = yield* start(dir, 'limit 3600')
        const switched = yield* start(dir, 'limit 18000')
        for (const id of [late, away, switched]) {
          yield* until(id, 'Failed')
          yield* threads.continueAfterLimit(id)
        }
        yield* threads.archive(away, true)
        yield* TestClock.adjust('2 hours')
        yield* threads.archive(away, false)
        yield* threads.configureThread(switched, AccountId.make('codex'), UNSET)
        const ran = { command: 'git status', code: 0 }
        for (const id of [late, away, switched]) {
          assert.strictEqual((yield* threads.findThread(id)).queue[0]?.text, GO_ON.text)
          yield* threads.tellRan(id, { text: 'It succeeded.', images: [], ran }, yield* threads.haltsOf(id))
          assert.deepStrictEqual((yield* threads.findThread(id)).queue, [], id === switched ? 'switched' : 'over')
          yield* until(id, 'Idle')
        }
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('goes once, also when the app quits just then', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      const going = yield* Deferred.make<void>()
      const file = Store.layer(join(dir, 'data.db'))
      const slow = Layer.effect(
        Store,
        Effect.map(Store, (store) =>
          Store.of({
            ...store,
            saveItems: (id, items) =>
              Effect.andThen(
                store.saveItems(id, items),
                items.some(({ content }) => content._tag === 'UserMessage' && content.text === GO_ON.text)
                  ? Effect.andThen(
                      Deferred.succeed(going, undefined),
                      Effect.promise(() => new Promise((done) => setTimeout(done, 50))),
                    )
                  : Effect.void,
              ),
          }),
        ),
      ).pipe(Layer.provideMerge(file))
      const app = yield* Scope.make()
      const id = yield* Effect.gen(function* () {
        const id = yield* start(dir, 'limit 60')
        yield* until(id, 'Failed')
        yield* (yield* Threads).continueAfterLimit(id)
        yield* TestClock.adjust('5 minutes')
        yield* Deferred.await(going)
        return id
      }).pipe(Effect.provide(yield* Layer.buildWithScope(layerOn(dir, slow), app)))
      yield* Scope.close(app, Exit.void)

      yield* Effect.gen(function* () {
        assert.deepEqual((yield* threadOf(id))?.queue, [])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('is still to be seen after a restart, until the chat goes on', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      const id = yield* Effect.gen(function* () {
        const id = yield* start(dir, 'limit 3600')
        yield* until(id, 'Failed')
        return id
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      const fork = yield* Effect.gen(function* () {
        const { state } = (yield* threadOf(id)) ?? {}
        assert.deepInclude(state, { _tag: 'Failed', reason: 'You’ve hit your session limit.' })
        assert.strictEqual(state?._tag === 'Failed' ? state.obstacle?._tag : null, 'Limit')
        const threads = yield* Threads
        yield* threads.sendTurn(id, 'more')
        yield* until(id, 'Idle')
        const more = (yield* threads.peek(id))?.items.findLast(({ content }) => content._tag === 'UserMessage')
        // Ends with the limit, which never stopped the fork itself.
        return (yield* threads.forkThread(id, more?.id ?? ItemId.make(''))).id
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* Effect.gen(function* () {
        assert.strictEqual((yield* threadOf(id))?.state._tag, 'Idle')
        assert.strictEqual((yield* threadOf(fork))?.state._tag, 'Idle')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect.each([
    ['a busy service', 'busy', 'Busy'],
    ['a missing network', 'offline', 'Offline'],
    ['a login that no longer works', 'expired', 'SignedOut'],
  ] as const)('is no different for a chat that %s stopped', ([, text, _tag]) =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const id = yield* Effect.gen(function* () {
        const id = yield* start(dir, text)
        yield* until(id, 'Failed')
        return id
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      yield* Effect.gen(function* () {
        const { state } = (yield* threadOf(id)) ?? {}
        assert.deepStrictEqual(state?._tag === 'Failed' ? state.obstacle : state, { _tag })
        yield* (yield* Threads).sendTurn(id, GO_ON.text)
        yield* until(id, 'Idle')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* threadOf(id))?.state._tag, 'Idle')
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('gives Codex a new process after a login that no longer works', () =>
    Effect.gen(function* () {
      const threads = yield* Threads
      const id = yield* start(yield* temporary, 'hello')
      yield* until(id, 'Idle')
      yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
      yield* threads.sendTurn(id, 'hello')
      yield* until(id, 'Idle')
      yield* threads.sendTurn(id, 'expired')
      yield* until(id, 'Failed')
      const state = (yield* threadOf(id))?.state
      assert.deepStrictEqual(state?._tag === 'Failed' && state.obstacle, { _tag: 'SignedOut' })
      yield* threads.sendTurn(id, GO_ON.text)
      yield* until(id, 'Idle')
      const said = (yield* threads.peek(id))?.items.flatMap(({ content }) =>
        content._tag === 'AgentMessage' ? [content.text] : [],
      )
      assert.include(said?.at(-1), `Resumed echo: ${GO_ON.text}`)
    }).pipe(Effect.provide(Layer.unwrap(Effect.map(temporary, layerOn)))),
  )

  it.effect('is no different for a chat that a quit cut off: looking at it is not going on', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const during = <A, E>(work: Effect.Effect<A, E, Threads>) =>
        work.pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      const obstacleOf = Effect.fnUntraced(function* (id: ThreadId) {
        const state = (yield* threadOf(id))?.state
        return state?._tag === 'Failed' ? state.obstacle : state?._tag
      })
      const [id, first] = yield* during(
        Effect.gen(function* () {
          const id = yield* start(dir, 'wait')
          yield* until(id, 'Running')
          // Its agent has yet to start when the app is quit.
          const first = yield* start(dir, 'hello')
          return [id, first] as const
        }),
      )
      yield* during(
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* obstacleOf(id), { _tag: 'CutOff', at: 0 })
          assert.deepStrictEqual(yield* obstacleOf(first), { _tag: 'CutOff', unsent: true, at: 0 })
          const threads = yield* Threads
          yield* threads.look([id, first], true)
          assert.isNull((yield* threadOf(id))?.unread)
          // Nor is picking another agent.
          yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
        }),
      )
      const forks = yield* during(
        Effect.gen(function* () {
          const threads = yield* Threads
          assert.deepStrictEqual(yield* obstacleOf(id), { _tag: 'CutOff', at: 0 })
          assert.deepStrictEqual(yield* obstacleOf(first), { _tag: 'CutOff', unsent: true, at: 0 })
          yield* threads.sendTurn(id, GO_ON.text)
          yield* threads.sendAgain(first)
          yield* until(id, 'Idle')
          yield* until(first, 'Idle')
          return yield* Effect.forEach([id, first], (one) =>
            Effect.gen(function* () {
              const last = (yield* threads.peek(one))?.items.findLast(({ content }) => content._tag === 'UserMessage')
              return (yield* threads.forkThread(one, last?.id ?? ItemId.make(''))).id
            }),
          )
        }),
      )
      yield* during(
        Effect.gen(function* () {
          for (const one of [id, first, ...forks]) assert.strictEqual(yield* obstacleOf(one), 'Idle')
        }),
      )
    }),
  )

  it.effect('is no different for one that a version without Go on cut off, unless it went on since', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      const during = <A, E>(work: Effect.Effect<A, E, Threads>) =>
        work.pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      const ids = yield* during(
        Effect.gen(function* () {
          const all: Array<ThreadId> = []
          for (const text of ['wait', 'wait', 'wait', 'hello']) {
            const id = yield* start(dir, text)
            yield* until(id, text === 'wait' ? 'Running' : 'Idle')
            all.push(id)
          }
          return all
        }),
      )
      const [quit, crashed, wentOn] = ids
      assert(quit && crashed && wentOn)
      yield* during(
        Effect.gen(function* () {
          yield* (yield* Threads).sendTurn(wentOn, 'hello')
          yield* until(wentOn, 'Idle')
        }),
      )
      const obstacle = "json ->> '$.content.obstacle._tag'"
      asBefore(join(dir, 'data.db'), (db) => {
        db.exec("UPDATE items SET json = json_remove(json, '$.content.obstacle')")
        db.prepare(`UPDATE items SET json = json_set(json, '$.content.text', ?)
          WHERE threadId = ? AND json ->> '$.content._tag' = 'Notice'`).run(
          'The app stopped while the agent was working.',
          crashed,
        )
        assert.lengthOf(db.prepare(`SELECT 1 FROM items WHERE ${obstacle} IS NOT NULL`).all(), 0)
      })
      yield* during(
        Effect.gen(function* () {
          const states = yield* Effect.forEach(ids, (id) => Effect.map(threadOf(id), (thread) => thread?.state))
          assert.deepStrictEqual(states, [
            { _tag: 'Failed', reason: 'The app was quit while the agent was working.', obstacle: { _tag: 'CutOff' } },
            { _tag: 'Failed', reason: 'The app stopped while the agent was working.', obstacle: { _tag: 'CutOff' } },
            { _tag: 'Idle' },
            { _tag: 'Idle' },
          ])
        }),
      )
    }),
  )

  it.effect('is still there when the folder is somewhere else, as the account is the same', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      const [shop, store, tree] = [join(dir, 'shop'), join(dir, 'store'), join(dir, 'tree')]
      mkdirSync(shop)
      mkdirSync(tree)
      const ids = yield* Effect.gen(function* () {
        const threads = yield* Threads
        const id = yield* start(shop, 'limit 3600')
        yield* until(id, 'Failed')
        const { id: projectId } = yield* threads.addProject(shop)
        const { id: inTree } = yield* threads.createThread(projectId, { worktree: { path: tree, base: null } })
        yield* threads.sendTurn(inTree, 'limit 3600')
        yield* until(inTree, 'Failed')
        renameSync(shop, store)
        rmSync(tree, { recursive: true })
        yield* threads.moveProject(projectId, store)
        yield* threads.moveThread(inTree, null)
        return [id, inTree]
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* Effect.gen(function* () {
        for (const id of ids) {
          const thread = yield* threadOf(id)
          assert.strictEqual(thread?.state._tag, 'Failed')
          // The window offers to go on when these are the same.
          assert.strictEqual(thread?.providerThreadOf, thread?.account)
          assert.isNull(thread?.context)
        }
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('says once why it can’t, without holding up the next chat', () =>
    Effect.gen(function* () {
      const [dir, folder] = [yield* temporary, yield* temporary]
      yield* TestClock.setTime(Date.now())
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        // The newest is the first in the list.
        const next = yield* start(dir, 'limit 3600')
        const stuck = yield* start(folder, 'limit 3600')
        for (const id of [next, stuck]) {
          yield* until(id, 'Failed')
          yield* threads.continueAfterLimit(id)
        }
        rmSync(folder, { recursive: true })
        yield* TestClock.adjust('62 minutes')
        yield* until(next, 'Idle')
        yield* TestClock.adjust('1 minute')
        const told = Effect.map(threads.peek(stuck), (chat) =>
          (chat?.items ?? []).flatMap(({ content }) =>
            content._tag === 'Notice' && content.text.startsWith('This chat could not go on.') ? [content.text] : [],
          ),
        )
        assert.deepStrictEqual(yield* told, [
          `This chat could not go on. This project’s folder is gone: ${folder}. Connect its disk, or choose where it is now.`,
        ])
        const { queue, state, unread } = yield* threads.findThread(stuck)
        assert.lengthOf(queue, 1)
        assert.strictEqual(state._tag, 'Failed')
        assert.isNumber(unread)
        // Nor by itself once the folder is back.
        mkdirSync(folder)
        yield* TestClock.adjust('1 minute')
        assert.lengthOf((yield* threads.findThread(stuck)).queue, 1)
        yield* threads.sendQueued(stuck)
        yield* until(stuck, 'Idle')
        assert.lengthOf(yield* told, 1)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('waits for the user when its time passed in the archive, but not when only a deletion was undone', () =>
    Effect.gen(function* () {
      const [dir, mac] = [yield* temporary, yield* sleepingMac]
      yield* TestClock.setTime(Date.now())
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const [away, undone, early, slept] = yield* Effect.all([
          start(dir, 'limit 3600'),
          start(dir, 'limit 3600'),
          start(dir, 'limit 3600'),
          start(dir, 'limit 18000'),
        ])
        for (const id of [away, undone, early, slept]) {
          yield* until(id, 'Failed')
          yield* threads.continueAfterLimit(id)
          yield* threads.archive(id, id === undone ? 'leaving' : true)
        }
        const waits = Effect.fnUntraced(function* (id: ThreadId) {
          const { queue, state } = yield* threads.findThread(id)
          assert.deepStrictEqual([queue.length, state._tag], [1, 'Failed'])
        })
        yield* threads.archive(early, false)
        yield* TestClock.adjust('30 minutes')
        yield* waits(early)
        const holdsUp = Effect.fnUntraced(function* (id: ThreadId, later = 0) {
          return isTakenUp(yield* threads.findThread(id), (yield* Clock.currentTimeMillis) + later)
        })
        // Until it goes, or no longer goes by itself.
        assert.deepStrictEqual([yield* holdsUp(early, 6 * HOUR), yield* holdsUp(early, 14 * HOUR)], [true, false])
        yield* TestClock.adjust('2 hours')
        yield* until(early, 'Idle')
        for (const id of [away, undone]) yield* threads.archive(id, false)
        yield* TestClock.adjust('10 seconds')
        yield* until(undone, 'Idle')
        yield* waits(away)
        assert.isFalse(yield* holdsUp(away))
        yield* threads.sendQueued(away)
        yield* until(away, 'Idle')

        // Back within the minute after a sleep, in which nothing goes yet.
        yield* mac.sleep(3 * HOUR)
        yield* TestClock.adjust('10 seconds')
        yield* threads.archive(slept, false)
        yield* TestClock.adjust('2 minutes')
        yield* waits(slept)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped, Effect.provide(mac.layer))
    }),
  )

  it.effect('still waits for the user after a restart when its time passed in the archive', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      const [away, undone] = yield* Effect.gen(function* () {
        const threads = yield* Threads
        const ids = yield* Effect.all([start(dir, 'limit 3600'), start(dir, 'limit 3600')])
        const [away, undone] = ids
        for (const id of ids) {
          yield* until(id, 'Failed')
          yield* threads.continueAfterLimit(id)
          yield* threads.archive(id, id === undone ? 'leaving' : true)
        }
        yield* TestClock.adjust('2 hours')
        for (const id of ids) yield* threads.archive(id, false)
        // Bringing back what isn't away changes nothing.
        yield* threads.archive(undone, false)
        const missed = yield* Effect.forEach(ids, (id) => threads.findThread(id))
        assert.deepStrictEqual(
          missed.map(({ queue }) => queue[0]?.missed),
          [true, undefined],
        )
        return [away, undone] as const
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* Effect.gen(function* () {
        const threads = yield* Threads
        yield* TestClock.adjust('10 seconds')
        yield* until(undone, 'Idle')
        assert.strictEqual((yield* threadOf(away))?.queue.length, 1)
        yield* threads.sendQueued(away)
        yield* until(away, 'Idle')
        assert.strictEqual((yield* threadOf(away))?.queue.length, 0)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('does not surprise anyone long after, and is dropped when something else is sent', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const id = yield* start(dir, `limit ${-13 * 3600}`)
        yield* until(id, 'Failed')
        yield* threads.continueAfterLimit(id)
        yield* TestClock.adjust('1 minute')
        assert.strictEqual((yield* threadOf(id))?.queue.length, 1)
        yield* threads.sendTurn(id, 'busy')
        yield* until(id, 'Failed')
        assert.strictEqual((yield* threadOf(id))?.queue.length, 0)
        assert.match((yield* Effect.flip(threads.continueAfterLimit(id))).message, /not known/)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )
})

describe('a limit that ends early', () => {
  const account = AccountId.make('claude')
  const used = (percent: number, fable = 5): PlanUse => ({
    limits: [limit(percent), limit(1, { period: '5 hours' }), limit(fable, { model: 'Fable' })],
    allowed: true,
  })
  const stopped = (resetsAt: number | null, named: { period: string; model: string | null } | null = limit(0)) =>
    ({
      ...{ account, providerThreadOf: account },
      state: { _tag: 'Failed', reason: 'x', obstacle: { _tag: 'Limit', limit: named, resetsAt } },
    }) as Thread

  it('is known by a reading that has it, with room in every limit', () => {
    const now = 10 * HOUR
    const chat = stopped(50 * HOUR)
    assert.isTrue(isLifted(chat, used(0), now))
    assert.isTrue(isLifted(chat, used(90), now))
    assert.isFalse(isLifted(chat, used(91), now))
    // The name of its limit can be that of all models, though it was that of one.
    assert.isFalse(isLifted(chat, used(50, 100), now))
    assert.isFalse(isLifted(chat, { ...used(0), allowed: false }, now))
    assert.isFalse(isLifted(chat, { limits: [], allowed: true }, now))
    assert.isFalse(isLifted(stopped(50 * HOUR, { period: 'Week', model: 'Opus' }), used(0), now))
    assert.isFalse(isLifted(stopped(50 * HOUR, null), used(0), now))
    // Nobody knows when it ends, or it is over anyway.
    assert.isFalse(isLifted(stopped(null), used(0), now))
    assert.isFalse(isLifted(stopped(now), used(0), now))
    // Of another account by now.
    assert.isFalse(isLifted({ ...chat, providerThreadOf: AccountId.make('codex') }, used(0), now))
  })

  it('is not told by a reading from before the stop, or right after it', () => {
    const notice = (at?: number): Item => ({
      ...item({ _tag: 'Notice', text: 'x', obstacle: { _tag: 'Limit', limit: null, resetsAt: 50 * HOUR } }, 'failed'),
      ...(at !== undefined && { at }),
    })
    for (const at of [HOUR + 1, HOUR, HOUR - 30_000, undefined]) assert.isNull(liftedIn([notice(at)], HOUR))
    const said = liftedIn([notice(HOUR - 60_000)], HOUR)
    assert.deepInclude(said?.content.obstacle, { resetsAt: HOUR - 60_000 })
    assert.isNull(liftedIn([notice(0), item({ _tag: 'UserMessage', text: 'more' })], HOUR))
  })

  it.effect('sends what waited for it, and lets the others go on with a click, also after a restart', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* TestClock.setTime(Date.now())
      let use: PlanUse = { limits: [limit(100, { period: '5 hours' })], allowed: true }
      const accounts = Layer.effect(
        Accounts,
        Effect.map(Accounts, (all) => Accounts.of({ ...all, usage: () => Effect.sync(() => use) })),
      )
      const layer = layerOn(dir, undefined, (agents) => accounts.pipe(Layer.provideMerge(agents)))
      const resetsAtOf = (id: ThreadId) =>
        Effect.map(threadOf(id), (thread) =>
          thread?.state._tag === 'Failed' && thread.state.obstacle?._tag === 'Limit'
            ? thread.state.obstacle.resetsAt
            : null,
        )
      const [other, over] = yield* Effect.gen(function* () {
        const threads = yield* Threads
        const [queued, other, away] = yield* Effect.all([
          start(dir, 'limit 360000'),
          start(dir, 'limit 360000'),
          start(dir, 'limit 360000'),
        ])
        for (const id of [queued, other, away]) yield* until(id, 'Failed')
        yield* threads.continueAfterLimit(queued)
        yield* threads.archive(away, true)
        const [before, beforeAway] = [yield* resetsAtOf(other), yield* resetsAtOf(away)]
        yield* TestClock.adjust('10 minutes')
        yield* threads.usage(account)
        yield* TestClock.adjust('10 seconds')
        assert.strictEqual((yield* threads.findThread(queued)).queue.length, 1)
        assert.strictEqual(yield* resetsAtOf(other), before)

        use = { ...use, limits: [limit(0, { period: '5 hours' })] }
        const now = yield* Clock.currentTimeMillis
        assert.deepStrictEqual(yield* threads.usage(account), use.limits)
        assert.strictEqual(yield* resetsAtOf(other), now - 60_000)
        assert.strictEqual(yield* resetsAtOf(away), beforeAway)
        yield* TestClock.adjust('10 seconds')
        yield* until(queued, 'Idle')
        assert.deepStrictEqual((yield* threads.findThread(queued)).queue, [])
        return [other, now - 60_000] as const
      }).pipe(Effect.provide(layer), Effect.scoped)
      yield* Effect.gen(function* () {
        assert.strictEqual(yield* resetsAtOf(other), over)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }),
  )
})

describe('going on by itself after a limit', () => {
  const now = 1_000_000_000
  const account = AccountId.make('claude')
  const chat = (resetsAt: number | null, over: Partial<Thread> = {}) =>
    ({
      ...{ account, providerThreadOf: account, archived: false, queue: [] },
      state: { _tag: 'Failed', reason: 'x', obstacle: { _tag: 'Limit', limit: null, resetsAt } },
      ...over,
    }) as Thread
  const said = (by?: Errand) => item({ _tag: 'UserMessage', text: 'a', ...(by && { by }) }, 'completed')
  const did = item({ _tag: 'Command', command: 'ls', output: '' }, 'completed')
  const failed = item({ _tag: 'Notice', text: 'x' }, 'failed')

  it('is for a limit that is over within 12 hours, and not twice', () => {
    const may = (thread: Thread, waits: Waits = 'hours') => mayGoOnAlone(thread, [said(), failed], waits, now)
    assert.isTrue(may(chat(now + HOUR)))
    assert.isFalse(may(chat(now + 13 * HOUR)))
    assert.isTrue(may(chat(now + 50 * HOUR), 'always'))
    assert.isFalse(may(chat(now + HOUR), 'off'))
    assert.isFalse(may(chat(null), 'always'))
    assert.isFalse(may(chat(now - 1)), 'it would fail again at once')
    assert.isFalse(may(chat(now + HOUR, { archived: true })))
    assert.isFalse(may(chat(now + HOUR, { account: AccountId.make('codex') })))
    const queue = [{ id: QueuedId.make('q'), text: 'x', images: [], at: now }]
    assert.isFalse(may(chat(now + HOUR, { queue })))
    const signIn = queue.map((message) => ({ ...message, by: 'signIn' as const, signIn: 'prod' }))
    assert.isTrue(may(chat(now + HOUR, { queue: signIn })), 'nobody knows when the user signs in')
  })
  it('ends when it led to nothing, and after three times, until the user writes', () => {
    const may = (...items: ReadonlyArray<Item>) => mayGoOnAlone(chat(now + HOUR), items, 'hours', now)
    const round = [said('limit'), did, failed]
    assert.isFalse(may(said(), did, failed, said('limit'), failed))
    assert.isTrue(may(said(), ...round, ...round))
    assert.isFalse(may(said(), ...round, said('pullRequest'), did, ...round, ...round))
    assert.isTrue(may(said(), ...round, ...round, ...round, said(), did, failed))
  })

  const sent = Effect.fnUntraced(function* (id: ThreadId) {
    const items = (yield* (yield* Threads).peek(id))?.items ?? []
    return items.flatMap(({ content }) => (content._tag === 'UserMessage' ? [content.by ?? 'user'] : []))
  })
  const queued = Effect.fnUntraced(function* (id: ThreadId) {
    // For whoever may add something.
    yield* Effect.promise(() => new Promise((done) => setTimeout(done, 50)))
    return ((yield* threadOf(id))?.queue ?? []).map(({ by, text }) => [by, text])
  })
  const own = ['limit', GO_ON.text]
  // The clock first, or everything that repeats catches up from 1970.
  const today = Layer.unwrap(
    Effect.andThen(
      TestClock.setTime(Date.now()),
      Effect.map(temporary, (dir) => layerOn(dir)),
    ),
  )

  it.effect('is only so once it is switched on, and then says so in the chat', () =>
    Effect.gen(function* () {
      const id = yield* start(yield* temporary, 'limit 3600')
      yield* until(id, 'Failed')
      assert.deepStrictEqual(yield* queued(id), [])
      yield* (yield* Preferences).set({ limits: { goOn: true, always: false } })
      yield* (yield* Threads).sendTurn(id, 'limit 3600')
      yield* until(id, 'Failed')
      assert.deepStrictEqual(yield* queued(id), [own])
      yield* TestClock.adjust('62 minutes')
      yield* until(id, 'Idle')
      assert.deepStrictEqual(yield* sent(id), ['user', 'user', 'limit'])
      assert.deepStrictEqual(yield* queued(id), [])
    }).pipe(Effect.provide(today)),
  )

  it.effect('waits for days only with Always, and no longer once that is taken back', () =>
    Effect.gen(function* () {
      const preferences = yield* Preferences
      const stopped = Effect.fnUntraced(function* (seconds: number) {
        const id = yield* start(yield* temporary, `limit ${seconds}`)
        yield* until(id, 'Failed')
        return id
      })
      const twoDays = 48 * 3_600
      yield* preferences.set({ limits: { goOn: true, always: false } })
      assert.deepStrictEqual(yield* queued(yield* stopped(twoDays)), [])
      yield* preferences.set({ limits: { goOn: true, always: true } })
      const [soon, goes, late] = [yield* stopped(3_600), yield* stopped(twoDays), yield* stopped(3 * twoDays)]
      for (const id of [soon, goes, late]) assert.deepStrictEqual(yield* queued(id), [own])
      yield* TestClock.adjust('47 hours')
      assert.deepStrictEqual(yield* sent(soon), ['user', 'limit'])
      yield* preferences.set({ limits: { goOn: true, always: false } })
      assert.deepStrictEqual(yield* queued(goes), [own])
      assert.deepStrictEqual(yield* queued(late), [])
      yield* TestClock.adjust('62 minutes')
      yield* until(goes, 'Idle')
      assert.deepStrictEqual(yield* sent(goes), ['user', 'limit'])
    }).pipe(Effect.provide(today)),
  )

  it.effect('does not call it that when the user sends it', () =>
    Effect.gen(function* () {
      const threads = yield* Threads
      yield* (yield* Preferences).set({ limits: { goOn: true, always: false } })
      const id = yield* start(yield* temporary, 'limit 3600')
      yield* until(id, 'Failed')
      assert.deepStrictEqual(yield* queued(id), [own])
      yield* threads.sendQueued(id)
      yield* until(id, 'Idle')
      assert.deepStrictEqual(yield* sent(id), ['user', 'user'])
    }).pipe(Effect.provide(today)),
  )

  it.effect('leaves alone what the user stopped, and ends with the switch or with another account', () =>
    Effect.gen(function* () {
      const [preferences, threads] = [yield* Preferences, yield* Threads]
      yield* preferences.set({ limits: { goOn: true, always: false } })
      const id = yield* start(yield* temporary, 'wait')
      yield* until(id, 'Running')
      yield* threads.interrupt(id)
      yield* until(id, 'Idle')
      yield* threads.sendTurn(id, 'limit 3600', [], 'later')
      yield* until(id, 'Failed')
      assert.deepStrictEqual(yield* queued(id), [])

      const again = Effect.gen(function* () {
        yield* threads.sendTurn(id, 'limit 3600')
        yield* until(id, 'Failed')
        assert.deepStrictEqual(yield* queued(id), [own])
      })
      yield* again
      yield* preferences.set({ limits: { goOn: false, always: false } })
      assert.deepStrictEqual(yield* queued(id), [])
      yield* preferences.set({ limits: { goOn: true, always: false } })
      yield* again
      yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
      assert.deepStrictEqual(yield* queued(id), [])
    }).pipe(Effect.provide(today)),
  )
})

describe('counting tokens', () => {
  it.effect('counts what an agent that wakes by itself uses on the day it does', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* Effect.gen(function* () {
        const store = yield* Store
        const count = (moment: string, input: number) =>
          TestClock.setTime(new Date(moment).getTime()).pipe(
            Effect.andThen(
              store.countTokens(
                {
                  threadId: ThreadId.make('t'),
                  turn: ItemId.make('a'),
                  account: AccountId.make('claude'),
                  provider: 'claude',
                  projectId: ProjectId.make('p'),
                },
                {
                  _tag: 'TokensUsed',
                  conversation: 'c',
                  total: { input, cached: 0, output: 0, cost: null },
                  first: { input, cached: 0, output: 0, cost: null },
                },
              ),
            ),
          )
        yield* count('2026-12-31T18:00', 1000)
        yield* count('2026-12-31T18:05', 1500)
        yield* count('2027-01-01T09:00', 5000)
        yield* count('2027-01-02T09:00', 9000)
      }).pipe(Effect.provide(Store.layer(join(dir, 'data.db'))), Effect.scoped)
      const db = new DatabaseSync(join(dir, 'data.db'), { readOnly: true })
      const rows = db.prepare('SELECT at, input FROM token_usage ORDER BY at').all()
      db.close()
      assert.deepEqual(
        rows.map(({ at, input }) => [new Date(Number(at)).getDate(), input]),
        [
          [31, 1500],
          [1, 3500],
          [2, 4000],
        ],
      )
    }),
  )

  it.effect('adds what is new to the turn, and outlives the thread', () =>
    Effect.gen(function* () {
      const dir = yield* temporary
      yield* Effect.gen(function* () {
        const [store, threads] = [yield* Store, yield* Threads]
        const id = yield* start(dir, 'hello')
        yield* until(id, 'Idle')
        yield* threads.sendTurn(id, 'again')
        yield* until(id, 'Idle')
        yield* threads.deleteThread(id)

        const use = (n: number) => ({ input: n, cached: 0, output: 0, cost: null })
        const count = (turn: string, total: number, first: number | null) =>
          store.countTokens(
            {
              threadId: id,
              turn: ItemId.make(turn),
              account: AccountId.make('codex'),
              provider: 'codex',
              projectId: ProjectId.make('p'),
            },
            { _tag: 'TokensUsed', conversation: 'c', total: use(total), first: first === null ? null : use(first) },
          )
        // Resumed from before the app counted.
        yield* count('a', 1000, null)
        yield* count('b', 1005, null)
        yield* count('b', 1007, null)
        yield* count('b', 1007, null)
        // Began again.
        yield* count('c', 3, null)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      const db = new DatabaseSync(join(dir, 'data.db'), { readOnly: true })
      const rows = db.prepare('SELECT provider, input, cost FROM token_usage ORDER BY rowid').all()
      db.close()
      assert.deepEqual(
        rows.map(({ cost, input, provider }) => [provider, input, cost]),
        [
          ['claude', 9000, 0.21],
          ['claude', 9000, 0.21],
          ['codex', 7, null],
          ['codex', 3, null],
        ],
      )
    }),
  )
})
