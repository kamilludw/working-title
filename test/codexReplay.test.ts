import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue, Stream } from 'effect'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import { openSession } from '../src/backend/codex/CodexDriver.ts'
import type { ProviderEvent } from '../src/backend/Driver.ts'
import { ProviderError } from '../src/backend/Driver.ts'
import { runTurn, scenario } from './codexScenario.ts'

const FIXTURES = join(import.meta.dirname, 'fixtures')

/** Plays the Codex side of a recording, checking that the client sends the same kinds of message in the same order. */
const replay = (file: string) =>
  Effect.gen(function* () {
    const log = readFileSync(join(FIXTURES, file), 'utf8').trimEnd().split('\n')
    const incoming = yield* Queue.make<string, ProviderError>()
    let next = 0
    const play = Effect.suspend(() => {
      const start = next
      while (log[next]?.startsWith('< ')) next++
      return Queue.offerAll(
        incoming,
        log.slice(start, next).map((line) => line.slice(2)),
      )
    })
    const kind = (line: string) => {
      const { id, method } = JSON.parse(line)
      return { id, method }
    }
    return {
      send: (line) =>
        Effect.suspend(() => {
          assert.deepStrictEqual(kind(line), kind((log[next++] ?? '> {}').slice(2)))
          return Effect.asVoid(play)
        }),
      lines: Stream.fromQueue(incoming),
    } satisfies AppServer.Transport
  })

const summary = (events: ReadonlyArray<ProviderEvent>) =>
  events.flatMap((event) => {
    switch (event._tag) {
      case 'ItemDelta':
        return []
      case 'ItemUpdated': {
        const { content, status } = event.item
        const text = 'text' in content ? content.text : content._tag === 'Command' ? content.output : ''
        return [`${content._tag} ${status} ${text}`.trim()]
      }
      case 'TurnEnded':
        return [`TurnEnded ${event.failure ?? 'ok'}`]
      default:
        return [event._tag]
    }
  })

const approval = ['Command running', 'ApprovalRequested', 'ApprovalResolved']

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('-turns.jsonl'))) {
  describe(file, () => {
    it.effect('approve, decline, interrupt and fail', () =>
      Effect.gen(function* () {
        const session = yield* openSession(yield* AppServer.make(yield* replay(file)), {}, null, [])
        const turns = yield* scenario(session)
        assert.deepStrictEqual(summary(turns.accepted), [
          'TurnStarted',
          ...approval,
          'Command completed from-command',
          'FileChange running',
          'FileChange completed',
          'AgentMessage running',
          'AgentMessage completed Reply to run and edit',
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.declined), [
          'TurnStarted',
          ...approval,
          'Command declined',
          'AgentMessage running',
          'AgentMessage completed Reply to run only',
          'TurnEnded ok',
        ])
        assert.deepStrictEqual(summary(turns.interrupted), ['TurnStarted', 'AgentMessage running', 'TurnEnded ok'])
        assert.match(summary(turns.failed).at(-1) ?? '', /^TurnEnded .*The model refused/)
      }),
    )

    it.effect('resume', () =>
      Effect.gen(function* () {
        const server = yield* AppServer.make(yield* replay(file.replace('-turns', '-resume')))
        const session = yield* openSession(server, {}, 'recorded-thread', [])
        const events = yield* runTurn(session, 'more', 'decline')
        assert.include(summary(events), 'AgentMessage completed Reply to more')
      }),
    )
  })
}

const scripted = (answers: Record<string, unknown>) =>
  Effect.gen(function* () {
    const incoming = yield* Queue.make<string, ProviderError>()
    const sent: Array<{ id?: number; method?: string; result?: unknown; error?: unknown }> = []
    const push = (message: object) => Queue.offer(incoming, JSON.stringify(message))
    const server = yield* AppServer.make({
      send: (line) =>
        Effect.suspend(() => {
          const message = JSON.parse(line)
          sent.push(message)
          return message.method && message.id !== undefined
            ? Effect.asVoid(push({ id: message.id, result: answers[message.method] ?? {} }))
            : Effect.void
        }),
      lines: Stream.fromQueue(incoming),
    })
    return { server, sent, push, crash: Queue.fail(incoming, new ProviderError({ message: 'Codex stopped.' })) }
  })
const signedIn = {
  'account/read': { account: null, requiresOpenaiAuth: false },
  'thread/start': { thread: { id: 't' } },
}

describe('Codex edge cases', () => {
  it.effect('explains a missing sign-in', () =>
    Effect.gen(function* () {
      const { server } = yield* scripted({ 'account/read': { account: null, requiresOpenaiAuth: true } })
      const error = yield* Effect.flip(openSession(server, {}, null, []))
      assert.include(error.message, 'not signed in')
    }),
  )

  it.effect('answers every request, even ones it does not know, and survives junk', () =>
    Effect.gen(function* () {
      const { server, sent, push } = yield* scripted(signedIn)
      const session = yield* openSession(server, {}, null, ['a notice'])
      yield* push({
        method: 'item/started',
        params: { threadId: 't', turnId: '1', item: { type: 'fromTheFuture', id: 'x' } },
      })
      yield* push({ id: 90, method: 'something/new', params: { threadId: 't' } })
      yield* push({ id: 91, method: 'something/new', params: { threadId: 'other' } })
      yield* push({ id: 92, method: 'item/tool/requestUserInput', params: { threadId: 't' } })
      yield* push({
        id: 'url',
        method: 'mcpServer/elicitation/request',
        params: { threadId: 't', mode: 'url', serverName: 's', message: 'm' },
      })
      yield* push({ method: 'turn/completed', params: { threadId: 't', turn: { id: '1', status: 'completed' } } })
      const events = yield* session.events.pipe(
        Stream.takeUntil((e) => e._tag === 'TurnEnded'),
        Stream.runCollect,
      )
      assert.deepStrictEqual(summary(events), ['Notice', 'Notice', 'Notice', 'Notice', 'TurnEnded ok'])
      const replies = sent.filter((message) => !message.method)
      assert.sameMembers(
        replies.map((reply) => String(reply.id)),
        ['90', '91', '92', 'url'],
      )
      assert.deepInclude(replies, { id: 92, result: { answers: {} } })
    }),
  )

  it.effect('asks before an MCP tool runs', () =>
    Effect.gen(function* () {
      const { server, sent, push } = yield* scripted(signedIn)
      const session = yield* openSession(server, {}, null, [])
      const params = {
        threadId: 't',
        mode: 'form',
        serverName: 'files',
        message: 'Run delete?',
        requestedSchema: { type: 'object', properties: {} },
      }
      yield* push({ id: 5, method: 'mcpServer/elicitation/request', params })
      const [event] = yield* session.events.pipe(Stream.take(1), Stream.runCollect)
      if (event?._tag !== 'ApprovalRequested') return assert.fail(`got ${event?._tag}`)
      assert.deepStrictEqual(event.approval.options, ['accept', 'decline'])
      yield* session.respond(event.approval.id, 'accept')
      assert.deepStrictEqual(sent.at(-1), { id: 5, result: { action: 'accept', content: {}, _meta: null } })
    }),
  )

  it.effect('fails events and pending requests when Codex dies', () =>
    Effect.gen(function* () {
      const { crash, server } = yield* scripted(signedIn)
      const session = yield* openSession(server, {}, null, [])
      yield* crash
      const error = yield* Effect.flip(Stream.runDrain(session.events))
      assert.strictEqual(error.message, 'Codex stopped.')
      assert.strictEqual((yield* Effect.flip(session.sendTurn('hi'))).message, 'Codex stopped.')
    }),
  )
})
