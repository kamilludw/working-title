import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Option, Queue, type Scope, Stream } from 'effect'
import { atLeastMedium } from '../src/backend/care/secondAnswers.ts'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent, type Session } from '../src/backend/Driver.ts'
import { claimIn, type DraftOf } from '../src/backend/draft/prompt.ts'
import {
  AccountId,
  type Catalog,
  type Item,
  type ItemContent,
  ItemId,
  type ThreadId,
  UNSET,
} from '../src/shared/domain.ts'
import { GO_ON, SIGNED_IN } from '../src/shared/limits.ts'
import { answeredLast } from '../src/shared/secondAnswer.ts'
import { pretending } from './agents.ts'
import { setupWith } from './careSetup.ts'

const item = (content: ItemContent, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(`${Math.random()}`),
  status,
  content,
})
const asked = (text: string, more: object = {}) => item({ _tag: 'UserMessage', text, ...more })
const said = (text: string) => item({ _tag: 'AgentMessage', text })
const ran = (command: string) => item({ _tag: 'Command', command, output: '' })

describe('what another agent is asked', () => {
  it('is the last question of the user, with what they added to it', () => {
    const question = asked('why?')
    const items = [
      asked('hello'),
      said('Hi.'),
      question,
      ran('ls'),
      asked('on Mac', { during: true }),
      said('Because.'),
    ]
    assert.deepStrictEqual(answeredLast(items), {
      first: question.id,
      question: { text: 'why?\n\non Mac', images: [] },
      answer: 'Because.',
    })
    for (const { text } of [GO_ON, SIGNED_IN]) {
      const after = answeredLast([...items, asked(text), said('And so.')])
      assert.deepStrictEqual(
        [after?.first, after?.question.text, after?.answer],
        [question.id, 'why?\n\non Mac', 'And so.'],
      )
    }
  })
  it('goes with what was said to it, not to what the app sent since', () => {
    const items = [asked('why?'), said('The cart.')]
    for (const more of [{ ran: { command: 'git status', code: 0 } }, { by: 'pullRequest' }]) {
      const later = [...items, asked('News.', more), said('All is clean.')]
      assert.strictEqual(answeredLast(later)?.answer, 'The cart.')
      assert.isNull(answeredLast([...later, item({ _tag: 'FileChange', changes: [] })]))
    }
    assert.strictEqual(answeredLast([...items, asked(GO_ON.text, { by: 'limit' }), said('Not it.')])?.answer, 'Not it.')
  })
  it('is nothing when the turn was cut off before the answer', () => {
    const items = [asked('why?'), said('Let me look.')]
    const stopped = item({ _tag: 'Notice', text: 'Stopped.' })
    const cut = { ...ran('ls'), status: 'interrupted' as const }
    const limit = item({ _tag: 'Notice', text: 'The limit is reached.' }, 'failed')
    const half = item({ _tag: 'AgentMessage', text: 'It is the' }, 'interrupted')
    for (const end of [stopped, cut, limit, half]) {
      assert.isNull(answeredLast([...items, end]))
      assert.strictEqual(answeredLast([...items, end, asked(GO_ON.text), said('The cart.')])?.answer, 'The cart.')
    }
    const failed = item({ _tag: 'Command', command: 'ls', output: '' }, 'failed')
    assert.isNotNull(answeredLast([...items, failed, said('The cart.')]))
  })
  it('is nothing without an answer, or once files were changed', () => {
    const change = item({ _tag: 'FileChange', changes: [] })
    for (const items of [[], [asked('why?')], [asked('why?'), said(' ')], [asked('fix it'), change, said('Done.')]])
      assert.isNull(answeredLast(items))
  })
})

it('reads what a comparison came to, also with text before it', () => {
  assert.deepStrictEqual(claimIn('A: {one}\n{"a": "x", "b": "The\\n cart.", "verdict": "different"}'), {
    claim: 'The cart.',
    isSame: false,
  })
  const code = { a: 'x', b: 'It is {} or {"a": 1}.', verdict: 'different' }
  assert.strictEqual(claimIn(`So {}:\n${JSON.stringify(code)}`)?.claim, code.b)
  assert.isTrue(claimIn('```json\n{"a": "x", "b": "y", "verdict": "same"}\n```')?.isSame)
  for (const answer of ['', 'same', '{"b": "", "verdict": "same"}', '{"b": "y", "verdict": "partly"}'])
    assert.isNull(claimIn(answer))
})

const model = { id: 'sol', name: 'Sol', speeds: [], defaultSpeed: 'standard', ultracode: false }
const catalog: Catalog = {
  defaults: { ...UNSET, model: 'sol', effort: 'low' },
  models: [{ ...model, efforts: ['low', 'medium', 'high'], defaultEffort: 'low' }],
}
it('has the other agent think at least a little', () => {
  assert.strictEqual(atLeastMedium(catalog, UNSET).effort, 'medium')
  assert.strictEqual(atLeastMedium(catalog, { ...UNSET, model: 'sol', effort: 'high' }).effort, 'high')
  const weak = { ...catalog, models: [{ ...model, efforts: ['low'], defaultEffort: 'low' }] }
  assert.isNull(atLeastMedium(weak, UNSET).effort)
})

/** What an agent does with its next turn. */
type Next = ReadonlyArray<ItemContent> | 'hangs' | 'stops'

const play = Effect.gen(function* () {
  const agent = {
    claude: [] as Next,
    codex: [] as Next,
    /** All that Codex was given. */
    given: [] as Array<string>,
    compared: [] as Array<string>,
    verdict: '' as string | null,
    end: Effect.void as Effect.Effect<unknown>,
  }
  const driver = (provider: 'claude' | 'codex') =>
    ({
      usage: () => Effect.succeed({ limits: [], allowed: true }),
      models: () => Effect.succeed(catalog),
      skills: () => Effect.succeed([]),
      draft: ({ text }: DraftOf) => {
        agent.compared.push(`${provider}: ${text}`)
        if (agent.verdict === 'never') return Effect.never
        return agent.verdict === null ? new ProviderError({ message: 'No.' }) : Effect.succeed(agent.verdict)
      },
      start: () =>
        Effect.gen(function* () {
          const events = yield* Queue.make<ProviderEvent, ProviderError>()
          const finish = (contents: ReadonlyArray<ItemContent>) =>
            Queue.offerAll(events, [
              ...contents.map((content) => ({ _tag: 'ItemUpdated', item: item(content) }) as const),
              { _tag: 'TurnEnded', failure: null },
            ])
          return {
            providerThreadId: `${Math.random()}`,
            events: Stream.fromQueue(events),
            sendTurn: (...[text, settings, told]: Parameters<Session['sendTurn']>) =>
              Effect.gen(function* () {
                if (provider === 'codex') agent.given.push(JSON.stringify([text, settings, told]))
                yield* Queue.offer(events, { _tag: 'TurnStarted' })
                const next = agent[provider]
                if (next === 'stops')
                  return yield* Queue.offer(events, { _tag: 'TurnEnded', failure: { reason: 'It broke.' } })
                if (next !== 'hangs') return yield* finish(next)
                agent.end = Effect.suspend(() => finish(agent[provider] as ReadonlyArray<ItemContent>))
              }),
            interrupt: Queue.offer(events, { _tag: 'TurnEnded', failure: null }),
            isNeeded: Effect.succeed(false),
            isAwaiting: Effect.succeed(false),
          } as unknown as Session
        }),
    }) as unknown as ProviderDriver
  const { launch } = yield* setupWith((dir) =>
    Layer.mergeAll(
      pretending(dir),
      Layer.succeed(Drivers, { claude: driver('claude'), codex: driver('codex'), local: driver('codex') }),
    ),
  )
  let app = yield* launch
  yield* Effect.addFinalizer(() => app.quit)
  const chats = Effect.suspend(() =>
    Effect.map(Stream.runHead(app.threads.workspace), (first) => Option.getOrThrow(first).threads),
  )
  const other = Effect.map(chats, (all) => all.find(({ provider }) => provider === 'codex') ?? assert.fail('no chat'))
  const main = yield* app.newThread
  yield* app.threads.renameThread(main, 'Orders')
  const say = Effect.fnUntraced(function* (text: string, ...contents: ReadonlyArray<ItemContent>) {
    agent.claude = contents
    yield* app.threads.sendTurn(main, text)
    yield* app.settled
  })
  const ask = Effect.suspend(() =>
    app.care.AskUnseen({ threadId: main, other: { accountId: AccountId.make('codex'), settings: UNSET } }),
  )
  yield* say('hello', { _tag: 'AgentMessage', text: 'An early reply.' })
  yield* say(
    'why?',
    { _tag: 'Reasoning', text: 'secret thought' },
    { _tag: 'Command', command: 'cat secret', output: 'secret file' },
    { _tag: 'AgentMessage', text: 'The secret answer.' },
  )
  const notices = (id: ThreadId) =>
    Effect.map(
      Effect.suspend(() => app.itemsOf(id)),
      (items) => items.flatMap(({ content }) => (content._tag === 'Notice' && content.chat ? [content] : [])),
    )
  return {
    ...{ agent, ask, main, other, say },
    app: () => app,
    pending: Effect.suspend(() => Effect.map(Stream.runHead(app.care.WatchSecondAnswers()), Option.getOrThrow)),
    result: Effect.map(notices(main), (all) => all.map(({ text }) => text)),
    restart: Effect.gen(function* () {
      yield* app.quit
      app = yield* launch
    }),
    pause: Effect.promise(() => setTimeout(300)),
  }
})
const verdict = (how: string) => `{"a": "x", "b": "the cart", "verdict": "${how}"}`
const LOOKED: ReadonlyArray<ItemContent> = [
  { _tag: 'Command', command: 'cat cart.ts', output: '' },
  { _tag: 'AgentMessage', text: 'It is the cart.' },
]

const run = <E>(name: string, test: Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () => Effect.scoped(test), 120_000)

describe('a second answer', () => {
  run(
    'is given without anything of the first',
    Effect.gen(function* () {
      const { agent, app, ask, main, other, pending, say } = yield* play
      agent.codex = LOOKED
      agent.verdict = verdict('different')
      yield* ask
      yield* app().settled
      assert.strictEqual(agent.given.length, 1)
      assert.include(agent.given[0], 'why?')
      assert.include(agent.given[0], 'An early reply.')
      assert.include(agent.given[0], '"effort":"medium"')
      assert.notInclude(agent.given[0], 'secret')
      const { archived, permission, title } = yield* other
      assert.deepStrictEqual([archived, permission, title], [true, 'ask', 'Second answer: Orders'])
      assert.deepStrictEqual(yield* pending, [])
      // Claude compares, whoever answered first.
      assert.match(
        agent.compared.join(),
        /^claude: [\s\S]*why\?[\s\S]*A:\n```\nThe secret answer.[\s\S]*B:\n```\nIt is the cart\./,
      )
      const next = yield* app().threads.createThread(app().projectId)
      assert.strictEqual(next.provider, 'claude')

      yield* say('fix it', { _tag: 'FileChange', changes: [] }, { _tag: 'AgentMessage', text: 'Done.' })
      assert.include((yield* Effect.flip(ask)).message, 'no answer')
      assert.isFalse((yield* app().threads.findThread(main)).archived)
    }),
  )
  for (const [name, codex, says, line] of [
    ['the same', LOOKED, verdict('same'), 'Codex says the same: the cart'],
    ['something else', LOOKED, verdict('different'), 'Codex says otherwise: the cart'],
    ['it without a look', LOOKED.slice(1), verdict('same'), 'Codex, without opening a file: the cart'],
    ['what can’t be compared', LOOKED, null, 'Codex has answered'],
  ] as const)
    run(
      `tells once when it says ${name}`,
      Effect.gen(function* () {
        const { agent, app, ask, result } = yield* play
        const before = app().told().length
        agent.codex = codex
        agent.verdict = says
        yield* ask
        yield* app().settled
        assert.deepStrictEqual(yield* result, [line])
        assert.deepStrictEqual(app().told().slice(before), [line])
      }),
    )
  run(
    'comes also when the user wrote on, and stays while they are in it',
    Effect.gen(function* () {
      const { agent, app, ask, main, other, pending, result } = yield* play
      agent.codex = 'hangs'
      agent.verdict = verdict('same')
      yield* ask
      yield* app().until(
        Effect.sync(() => agent.given.length),
        (count) => count === 1,
      )
      assert.strictEqual((yield* pending).length, 1)
      assert.include((yield* Effect.flip(ask)).message, 'still on')
      agent.claude = [{ _tag: 'AgentMessage', text: 'Now it rains.' }]
      yield* app().threads.sendTurn(main, 'and now?')
      yield* app().until(app().itemsOf(main), (items) => JSON.stringify(items).includes('rains'))
      yield* app().idle(main)
      const { id } = yield* other
      yield* app().threads.look([id], true)
      agent.codex = LOOKED
      yield* agent.end
      yield* app().settled
      assert.deepStrictEqual(yield* result, ['Codex says the same: the cart'])
      assert.notInclude(agent.compared.join(), 'rains')
      assert.isFalse((yield* other).archived)
    }),
  )
  run(
    'waits for the end of what the first is at',
    Effect.gen(function* () {
      const { agent, app, ask, main, other, pause, pending, result } = yield* play
      agent.codex = 'hangs'
      agent.verdict = verdict('different')
      yield* ask
      yield* app().until(
        Effect.sync(() => agent.given.length),
        (count) => count === 1,
      )
      const endCodex = agent.end
      agent.claude = 'hangs'
      yield* app().threads.sendTurn(main, 'and now?')
      yield* app().until(
        Effect.sync(() => agent.end),
        (end) => end !== endCodex,
      )
      const before = app().told().length
      agent.codex = LOOKED
      yield* endCodex
      yield* app().until(other, ({ archived }) => archived)
      yield* pause
      assert.deepStrictEqual(yield* result, [])
      assert.deepStrictEqual(
        (yield* pending).map(({ isAnswered }) => isAnswered),
        [true],
      )
      assert.deepStrictEqual(app().told().slice(before), [])

      agent.claude = [{ _tag: 'AgentMessage', text: 'Now it rains.' }]
      yield* agent.end
      yield* app().until(pending, (all) => all.length === 0)
      yield* app().settled
      const line = 'Codex says otherwise: the cart'
      assert.deepStrictEqual(yield* result, [line])
      const last = (yield* app().itemsOf(main)).at(-1)?.content
      assert.strictEqual(last?._tag === 'Notice' ? last.text : null, line)
      assert.deepStrictEqual(app().told().slice(before), ['Now it rains.', line])
    }),
  )
  run(
    'comes after a failure or a restart, once it goes on',
    Effect.gen(function* () {
      const { agent, app, ask, other, pause, pending, restart, result } = yield* play
      agent.codex = 'stops'
      agent.verdict = verdict('same')
      yield* ask
      yield* app().settled
      assert.deepStrictEqual([yield* result, (yield* pending).length], [[], 1])
      yield* restart
      yield* pause
      assert.deepStrictEqual([yield* result, (yield* pending).length], [[], 1])
      agent.codex = LOOKED
      yield* app().threads.sendTurn((yield* other).id, GO_ON.text)
      yield* app().settled
      assert.deepStrictEqual(yield* result, ['Codex says the same: the cart'])
      assert.isTrue((yield* other).archived)
    }),
  )
  run(
    'is told after a restart in the middle of the turn that it waits for',
    Effect.gen(function* () {
      const { agent, app, ask, main, pending, restart, result } = yield* play
      agent.codex = 'hangs'
      agent.verdict = verdict('same')
      yield* ask
      yield* app().until(
        Effect.sync(() => agent.given.length),
        (count) => count === 1,
      )
      const endCodex = agent.end
      agent.claude = 'hangs'
      yield* app().threads.sendTurn(main, 'and now?')
      agent.codex = LOOKED
      yield* endCodex
      yield* app().until(pending, ([first]) => first?.isAnswered === true)
      assert.deepStrictEqual(yield* result, [])
      yield* restart
      yield* app().until(pending, (all) => all.length === 0)
      assert.deepStrictEqual(yield* result, ['Codex says the same: the cart'])
    }),
  )
  run(
    'is compared after a restart that cut that off',
    Effect.gen(function* () {
      const { agent, app, ask, restart, pending, result } = yield* play
      agent.codex = LOOKED
      agent.verdict = 'never'
      yield* ask
      yield* app().until(
        Effect.sync(() => agent.compared.length),
        (count) => count === 1,
      )
      assert.deepStrictEqual(yield* result, [])
      agent.verdict = verdict('same')
      yield* restart
      yield* app().until(pending, (all) => all.length === 0)
      assert.deepStrictEqual(yield* result, ['Codex says the same: the cart'])
    }),
  )
})
