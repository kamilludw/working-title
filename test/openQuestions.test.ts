import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { answeredItem, openItem } from '../src/backend/questions.ts'
import {
  Answer,
  ApprovalId,
  ImageId,
  type Item,
  type ItemContent,
  ItemId,
  type Message,
  QueuedId,
} from '../src/shared/domain.ts'
import { GO_ON, SIGNED_IN } from '../src/shared/limits.ts'
import { answeredBy, answersAsText, askingIn, repliesIn, seenIn } from '../src/shared/openQuestions.ts'

const item = (content: ItemContent, index: number): Item => ({
  id: ItemId.make(`${index}`),
  status: 'completed',
  content,
})
const asks = { id: 'db', text: 'Which database?', options: [], many: false, open: true, secret: false }

describe('a question that the agent goes on without', () => {
  it('is open until the user says something, not until the app does', () => {
    const question = { _tag: 'AgentMessage', text: 'Which database?', asks: [asks] } as const
    const openAfter = (...said: ReadonlyArray<ItemContent>) =>
      askingIn([question, ...said].map(item), { queue: [], handed: [] }).length
    assert.strictEqual(openAfter({ _tag: 'AgentMessage', text: 'Going on.' }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'Fix what your changes broke.', by: 'check' }), 1)
    const ran = { command: 'ls', code: 0 }
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'I ran ls.', ran }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: GO_ON.text }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: SIGNED_IN.text }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'SQLite' }), 0)
    const id = QueuedId.make('q')
    const openWith = (message: Message) =>
      askingIn([item(question, 0)], { queue: [{ id, ...message }], handed: [id] }).length
    assert.strictEqual(openWith(GO_ON), 1)
    assert.strictEqual(openWith({ text: 'SQLite', images: [] }), 0)
  })

  it('is answered by what the user typed at a later card, not by what they chose there', () => {
    const card = { _tag: 'Questions', id: ApprovalId.make('1'), questions: [asks] } as const
    const offer = item({ _tag: 'AgentMessage', text: 'Shall I open the PR?', replies: ['Yes', 'No'] }, 0)
    const openAfter = (...later: ReadonlyArray<Item>) => repliesIn([offer, ...later], { queue: [], handed: [] }).length
    assert.strictEqual(openAfter(answeredItem(card, { db: ['Postgres'] })), 2)
    assert.strictEqual(openAfter(answeredItem(card, 'decline')), 2)
    assert.strictEqual(openAfter(answeredItem(card, { _tag: 'Words', text: 'Postgres, and yes, open the PR' })), 0)
  })

  it('stays open when the user types an answer to a later card, which hid it', () => {
    const card = { _tag: 'Questions', id: ApprovalId.make('1'), questions: [asks] } as const
    const table = openItem({ ...card, questions: [{ ...asks, text: 'Which table?' }] }, 0, 600_000)
    const typed = answeredItem(card, { _tag: 'Words', text: 'Postgres' })
    assert.deepStrictEqual(askingIn([table, typed], { queue: [], handed: [] }), [table])
    const said = item({ _tag: 'UserMessage', text: 'Call it prices' }, 1)
    assert.deepStrictEqual(askingIn([table, typed, said], { queue: [], handed: [] }), [])
  })

  it('is only answered by a message that was written after it', () => {
    const question = (text: string): ItemContent => ({ _tag: 'AgentMessage', text, asks: [asks] })
    const items = [question('One?'), { _tag: 'AgentMessage', text: 'Going on.' }, question('Two?')] as const
    const open = (upTo: ItemId | null | undefined, isRead: boolean, isHanded = true) => {
      const message = { text: 'a', ...(upTo !== undefined && { upTo }) }
      const read = isRead ? [{ _tag: 'UserMessage', ...message } as const] : []
      const id = QueuedId.make('q')
      const queue = isRead ? [] : [{ id, images: [], ...message }]
      return askingIn([...items, ...read].map(item), { queue, handed: isHanded ? [id] : [] }).map(({ id }) => id)
    }
    for (const isRead of [true, false]) {
      assert.deepStrictEqual(open(ItemId.make('1'), isRead), ['2'])
      assert.deepStrictEqual(open(ItemId.make('2'), isRead), [])
      assert.deepStrictEqual(open(undefined, isRead), [])
      assert.deepStrictEqual(open(null, isRead), ['0', '2'])
    }
    assert.deepStrictEqual(open(ItemId.make('2'), false, false), ['0', '2'], 'it waits for the end of the turn')
  })

  it('isn’t seen while the message that will have it is still being written', () => {
    const [first, second] = [
      { _tag: 'AgentMessage', text: 'One?', asks: [asks] },
      { _tag: 'AgentMessage', text: 'Two' },
    ] as const
    const [asked, writing] = [item(first, 0), { ...item(second, 1), status: 'running' as const }]
    assert.deepStrictEqual(seenIn([asked, writing]), { upTo: asked.id })
    assert.deepStrictEqual(seenIn([asked, { ...writing, content: first }]), { upTo: writing.id })
    assert.deepStrictEqual(seenIn([asked, { ...writing, status: 'completed' }]), { upTo: writing.id })
    assert.deepStrictEqual(seenIn([writing]), { upTo: null })
  })
})

it('puts what was ticked into words, without the questions that have nothing', () => {
  const one = { ...asks, id: 'one', text: 'One?' }
  assert.strictEqual(answersAsText([one], { one: ['a', 'b'] }), 'a, b')
  assert.strictEqual(answersAsText([one], { one: ['a'] }, true), 'One?\na')
  const two = { ...asks, id: 'two', text: 'Two?' }
  assert.strictEqual(answersAsText([one, two], { one: ['a'], two: ['b'] }), 'One?\na\n\nTwo?\nb')
  assert.strictEqual(answersAsText([one, two], { one: [], two: ['b'] }), 'Two?\nb')
  assert.strictEqual(answersAsText([one, two], {}), '')
})

it('takes a plain message for the answer to a card of Claude’s', () => {
  const action = { _tag: 'Action', id: ApprovalId.make('1'), title: '', detail: '', reason: null, options: [] } as const
  const card = { _tag: 'Questions', id: ApprovalId.make('2'), questions: [asks] } as const
  const words = { text: 'yes', images: [] }
  assert.strictEqual(answeredBy(words, 'claude', [action, card]), card)
  assert.isUndefined(answeredBy(words, 'claude', [action]))
  assert.isUndefined(answeredBy(words, 'codex', [card]))
  assert.isUndefined(
    answeredBy({ ...words, images: [ImageId.make('00000000-0000-0000-0000-000000000000.png')] }, 'claude', [card]),
  )
  assert.isUndefined(answeredBy({ ...words, text: '/compact' }, 'claude', [card]))
  assert.strictEqual(answeredBy({ ...words, text: '/tmp/a.txt' }, 'claude', [card]), card)
})

it('sends answers as they are, though the app fills in what a request leaves out', () => {
  const answers = { layout: ['Beside'] }
  assert.deepStrictEqual(Schema.Struct({ answer: Answer }).make({ answer: answers }), { answer: answers })
})
