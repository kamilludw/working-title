import { assert, it } from '@effect/vitest'
import { Effect, Exit, Queue, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { openSession as openClaude } from '../src/backend/claude/ClaudeDriver.ts'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import { openSession as openCodex } from '../src/backend/codex/CodexDriver.ts'
import { threadParams } from '../src/backend/codex/config.ts'
import type { ProviderError, ProviderEvent, Session } from '../src/backend/Driver.ts'
import { ApprovalId, ItemId, QueuedId, UNSET } from '../src/shared/domain.ts'
import { CONTEXT, fakeClaude, type Json, type Line, OPTIONS } from './fakeClaude.ts'

/** Something that can happen, and when. */
type Move = readonly [can: () => unknown, act: () => unknown]

/** How far an agent is. */
class State {
  /** The reply that isn't over. */
  half: string | null = null
  /** The connection broke in one, which has yet to be said anew. */
  isCut = false
  hasChild = false
  hasFailed = false
  wasKilled = false
  /** Stop or a failure leaves open what the chat then closes. */
  wasBrokenOff = false
  asked: string | null = null
  /** The answers to each request that it didn't take back. */
  readonly answers = new Map<string, number>()
  readonly read: Array<string> = []

  answered(id: string) {
    if (this.answers.has(id)) this.answers.set(id, (this.answers.get(id) ?? 0) + 1)
    this.asked = null
  }
  /** With the turn that it was for. */
  ended(how: string, takeBack: (id: string) => void) {
    if (this.asked) takeBack(this.asked)
    this.answers.delete(this.asked ?? '')
    this.asked = this.half = null
    this.isCut = false
    this.hasFailed = how === 'failed'
    this.wasBrokenOff ||= this.hasFailed
  }
}

interface Agent {
  readonly session: Session
  readonly is: State
  readonly isAtWork: () => boolean
  readonly speak: (id: string) => void
  readonly finish: (id: string) => void
  readonly request: (id: string) => void
  readonly end: (how: string) => void
  readonly child: () => void
  readonly endChild: (how: string) => void
  /** What only this one does. */
  readonly own: ReadonlyArray<Move>
}

/** Codex, which answers when it likes. Its turn can end before that of its subagent. */
const codex = Effect.gen(function* () {
  const is = new State()
  const lines = yield* Queue.make<string, ProviderError>()
  const push = (message: object) => void Queue.offerUnsafe(lines, JSON.stringify(message))
  const tell = (method: string, params: object) => push({ method, params: { threadId: 't', turnId: turn, ...params } })
  const inbox: Array<{ id: number; method: string; params: Json }> = []
  const unread: Array<string> = []
  let isSetUp = false
  let [turn, turns]: [string | null, number] = [null, 0]
  const speech = (method: string, id: string, text: string) =>
    tell(`item/${method}`, { item: { type: 'agentMessage', id, text } })
  const resolved = (id: string) => tell('serverRequest/resolved', { requestId: Number(id) })
  const end = (status: string) => {
    is.ended(status, resolved)
    tell('turn/completed', { turn: { id: turn, status, error: { message: 'Broke.' } } })
    turn = null
    unread.length = 0
  }
  const endChild = (status: string) => {
    is.hasChild = false
    tell('turn/completed', { threadId: 'child', turn: { id: 'c', status } })
  }
  const readNext = () => {
    const clientId = unread.shift() ?? ''
    is.read.push(clientId)
    tell('item/completed', { item: { type: 'userMessage', clientId } })
  }
  const answer = () => {
    const { id, method, params } = inbox.shift() ?? assert.fail()
    const at = params.expectedTurnId ?? params.turnId ?? turn
    if (at !== turn && !(at === 'c' && is.hasChild)) return push({ id, error: { message: 'no active turn' } })
    if (method === 'turn/interrupt') at === turn ? end('interrupted') : endChild('interrupted')
    if (method === 'turn/start' && turn === null) {
      turn = `turn${turns++}`
      tell('turn/started', { turn: { id: turn } })
    }
    if (params.clientUserMessageId) unread.push(String(params.clientUserMessageId))
    else if (method === 'turn/start') is.read.push((params.input as Array<{ text: string }>)[0]?.text ?? '')
    push({ id, result: { data: [], thread: { parentThreadId: 't' } } })
  }
  const SET_UP: Record<string, object> = {
    'account/read': { account: null, requiresOpenaiAuth: false },
    'thread/start': { thread: { id: 't' }, model: 'preset' },
  }
  const server = yield* AppServer.make({
    send: (line) =>
      Effect.sync(() => {
        const message = JSON.parse(line)
        if (message.method === undefined) {
          is.answered(String(message.id))
          resolved(message.id)
        } else if (message.id === undefined) return
        else if (isSetUp) inbox.push(message)
        else push({ id: message.id, result: SET_UP[message.method] ?? { userAgent: 'codex/0.179.0' } })
      }),
    lines: Stream.fromQueue(lines),
    kill: Effect.sync(() => {
      is.wasKilled = true
    }),
  })
  const params = threadParams('/repo', CONTEXT, { config: {}, needs: [] }, 'edit', [])
  const session = yield* openCodex(server, params, null, [])
  isSetUp = true
  return {
    session,
    is,
    // It takes in a message before it goes on.
    isAtWork: () => turn !== null && !inbox.some(({ method }) => method === 'turn/start'),
    speak: (id) => speech('started', id, ''),
    finish: (id) => speech('completed', id, 'Hi'),
    request: (id) =>
      push({
        id: Number(id),
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 't', turnId: turn, itemId: 'x' },
      }),
    end,
    child: () => tell('turn/started', { threadId: 'child', turn: { id: 'c' } }),
    endChild,
    own: [
      [() => inbox.length, answer],
      [() => turn && !is.asked && unread.length, readNext],
    ],
  } satisfies Agent
})

/** Claude, which goes on by itself when its subagent in the background reports. */
const claude = Effect.gen(function* () {
  const is = new State()
  const inbox: Array<Line> = []
  const queue: Array<string> = []
  let [isBusy, isTurn] = [false, false]
  const process = fakeClaude((line) => {
    const subtype = line.request?.subtype
    if (subtype === 'initialize') respond(line, { account: { apiProvider: 'firstParty' }, settings_applied: true })
    else if (subtype === 'get_context_usage') respond(line, { categories: [], totalTokens: 1, rawMaxTokens: 9 })
    else if (line.type === 'control_response') is.answered(String((line.response as Json).request_id))
    else inbox.push(line)
  })
  const say = (type: string, rest: object) =>
    process.say({ type, session_id: 's', uuid: 'u', parent_tool_use_id: null, ...rest })
  const system = (subtype: string, rest: object = {}) => say('system', { subtype, ...rest })
  const respond = ({ request_id }: Line, response: object) =>
    process.say({ type: 'control_response', response: { subtype: 'success', request_id, response } })
  const assistant = (content: object) => say('assistant', { message: { id: 'm', content: [content] } })
  const about = (id: string, state: string) => id && say('command_lifecycle', { command_uuid: id, state })
  const finish = () => {
    if (is.half) assistant({ type: 'text', text: 'Hi' })
    is.half = null
  }
  const readNext = () => {
    finish()
    const id = queue.shift() ?? ''
    if (!isBusy) system('session_state_changed', { state: 'running' })
    if (!isTurn) system('init', { mcp_servers: [], capabilities: ['msg_lifecycle_v1'] })
    isBusy = isTurn = true
    about(id, 'started')
    if (id) is.read.push(id.replace('=', ''))
  }
  const end = (how: string) => {
    is.ended(how, (id) => process.say({ type: 'control_cancel_request', request_id: id }))
    const status = { is_error: how !== 'completed', ...(how === 'interrupted' && { terminal_reason: 'aborted_tools' }) }
    say('result', { subtype: 'success', result: 'Broke.', ...status })
    isTurn = false
  }
  const endChild = (status: string) => {
    system('task_notification', { task_id: 'c', tool_use_id: 'c', status, summary: 'Done.' })
    is.hasChild = false
    if (status === 'completed') queue.push('')
  }
  const answer = () => {
    const line = inbox.shift() ?? assert.fail()
    if (line.type === 'user') return void queue.push(String(line.uuid))
    const at = queue.indexOf(String(line.request?.message_uuid))
    if (at >= 0) about(queue.splice(at, 1)[0] ?? '', 'cancelled')
    respond(line, { cancelled: at >= 0 })
    if (line.request?.subtype !== 'interrupt') return
    if (is.hasChild) endChild('stopped')
    finish()
    if (isTurn) end('interrupted')
  }
  const idle = () => {
    isBusy = false
    system('session_state_changed', { state: 'idle' })
  }
  const kill = Effect.sync(() => {
    is.wasKilled = true
  })
  const event = (event: object) => say('stream_event', { event })
  const session = yield* openClaude(OPTIONS, { ...process.launcher, kill }, null, [])
  return {
    session,
    is,
    isAtWork: () => isTurn,
    speak: (id) => {
      event({ type: 'message_start', message: { id } })
      event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    },
    finish,
    request: (id) => {
      const request = { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'make' }, tool_use_id: id }
      process.say({ type: 'control_request', request_id: id, request })
    },
    end,
    child: () => {
      assistant({ type: 'tool_use', id: 'c', name: 'Agent', input: { description: 'Help', prompt: 'Help' } })
      system('task_started', { task_id: 'c', tool_use_id: 'c', task_type: 'local_agent', is_backgrounded: true })
    },
    endChild,
    own: [
      [() => inbox.length, answer],
      [() => queue.length && !is.asked, readNext],
      [() => isBusy && !isTurn && !is.hasChild && !queue.length, idle],
    ],
  } satisfies Agent
})

/** Claude's SDK reads its process between two rounds of Node's. */
const settle = Effect.promise(async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
})

/** Below `n`, the same for each seed. */
const random = (seed: number) => {
  let at = seed * 7919
  return (n: number) => {
    at = (Math.imul(at, 1_103_515_245) + 12_345) & 0x7fffffff
    return (at >> 12) % n
  }
}

/** A user and an agent at random, as `Threads` would have them. Gives what may never be. */
const play = Effect.fnUntraced(function* (open: Effect.Effect<Agent, ProviderError, Scope.Scope>, seed: number) {
  const pick = random(seed)
  const scope = yield* Scope.make()
  const agent = yield* open.pipe(Scope.provide(scope))
  const { is, session } = agent
  const faults: Array<string> = []
  const cards = new Set<ApprovalId>()
  const running = new Set<ItemId>()
  const written: Array<string> = []
  /** What the agent isn't known to have read. The first begins the next turn. */
  const waiting: Array<string> = []
  let chat: 'idle' | 'sending' | 'sent' | 'working' | 'closed' = 'idle'
  let ids = 0
  const send = Effect.gen(function* () {
    const text = waiting.shift()
    if (text === undefined) return
    chat = 'sending'
    // By another id than in the queue, as the app does.
    yield* session.sendTurn(text, UNSET, [], [], false, ItemId.make(`=${text}`))
    if (chat === 'sending') chat = 'sent'
  })
  const onEvent = (event: ProviderEvent): Effect.Effect<unknown> => {
    if (chat === 'closed') faults.push(`${event._tag} after the end`)
    switch (event._tag) {
      case 'TurnStarted':
        if (chat === 'working') faults.push('two turns at once')
        chat = 'working'
        break
      case 'TurnEnded':
        if (chat !== 'working') faults.push('an end without a turn')
        if ((event.failure !== null) !== is.hasFailed) faults.push('an end that isn’t so')
        if (!is.wasBrokenOff && running.size > 0) faults.push(`still open: ${[...running]}`)
        chat = 'idle'
        is.wasBrokenOff = false
        cards.clear()
        running.clear()
        return Effect.forkIn(send, scope)
      case 'Steered':
        if (!waiting.includes(event.id)) faults.push(`${event.id} was read, but sent anew`)
        else waiting.splice(waiting.indexOf(event.id), 1)
        break
      case 'ApprovalRequested':
        cards.add(event.approval.id)
        break
      case 'ApprovalResolved':
        cards.delete(event.id)
        break
      case 'ItemUpdated':
        if (chat === 'idle' && event.item.status === 'running') faults.push('an item without a turn')
        event.item.status === 'running' ? running.add(event.item.id) : running.delete(event.item.id)
    }
    return Effect.void
  }
  yield* session.events.pipe(Stream.runForEach(onEvent), Effect.ignore, Effect.forkChild)

  const write = () => {
    const id = QueuedId.make(`q${written.length}`)
    written.push(id)
    waiting.push(id)
    // Refused, it stays to be sent.
    return chat === 'idle' ? send : session.steer(id, id, [])
  }
  const stop = () => {
    is.wasBrokenOff = true
    return session.interrupt
  }
  const respond = () => {
    const [id = ApprovalId.make('')] = cards
    cards.delete(id)
    return session.respond(id, pick(2) ? 'accept' : 'decline')
  }
  const speak = () => {
    is.half = `i${ids++}`
    is.isCut = false
    agent.speak(is.half)
  }
  const finish = () => {
    agent.finish(is.half ?? '')
    is.half = null
  }
  const request = () => {
    is.asked = String(ids++)
    is.answers.set(is.asked, 0)
    agent.request(is.asked)
  }
  const child = () => {
    is.hasChild = true
    agent.child()
  }
  const breakOff = () => {
    is.half = null
    is.isCut = true
  }
  const isFree = () => agent.isAtWork() && is.asked === null
  const canStep = () => isFree() && !is.half && !is.isCut
  /** What brings all to an end. */
  const closing: ReadonlyArray<Move> = [
    ...agent.own,
    ...agent.own,
    [() => cards.size, respond],
    [() => isFree() && is.half, finish],
    [() => isFree() && is.isCut, speak],
    [canStep, () => agent.end('completed')],
    [() => is.hasChild, () => agent.endChild('completed')],
  ]
  const moves: ReadonlyArray<Move> = [
    ...closing,
    [() => written.length < 6, write],
    [() => chat === 'sent' || chat === 'working', stop],
    [canStep, speak],
    [() => is.half, breakOff],
    [() => is.half, breakOff],
    [canStep, request],
    [isFree, () => agent.end('failed')],
    [() => canStep() && !is.hasChild, child],
  ]
  const step = Effect.fnUntraced(function* (moves: ReadonlyArray<Move>) {
    const able = moves.filter(([can]) => can())
    const done = able[pick(able.length || 1)]?.[1]()
    if (Effect.isEffect(done)) yield* Effect.forkIn(Effect.ignore(done as Effect.Effect<unknown, unknown>), scope)
    yield* settle
    return able.length > 0
  })
  for (let i = 0; i < 40; i++) yield* step(moves)

  // Every fourth is closed in the middle of it.
  if (seed % 4 > 0) {
    while (yield* step(closing));
    if (chat !== 'idle' || waiting.length > 0) faults.push(`${chat} at the end`)
    if (is.read.toSorted().join() !== written.join()) faults.push(`read ${is.read}`)
    if ([...is.answers.values()].some((times) => times !== 1)) faults.push('a request without an answer')
  }
  // Which stops the turn too.
  is.wasBrokenOff = true
  const closed = yield* Effect.forkChild(Scope.close(scope, Exit.void))
  while (closed.pollUnsafe() === undefined) {
    yield* step(closing)
    yield* TestClock.adjust('100 millis')
  }
  chat = 'closed'
  yield* settle
  if ([...is.answers.values()].some((times) => times > 1)) faults.push('a request with two answers')
  if (is.wasKilled) faults.push('killed, although it answers')
  return faults
})

for (const [name, open] of Object.entries({ codex, claude }))
  it.effect(`${name}: whatever happens, every turn ends once, and every message and request is dealt with once`, () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 100; seed++) assert.deepStrictEqual(yield* play(open, seed), [], `seed ${seed}`)
    }),
  )
