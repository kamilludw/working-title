import { assert, describe, it } from '@effect/vitest'
import { type Item, type ItemContent, ItemId, type Message, QueuedId } from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { askingIn, seenIn } from '../src/shared/openQuestions.ts'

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
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'Fix what it found.', by: 'check' }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: GO_ON.text }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'SQLite' }), 0)
    const id = QueuedId.make('q')
    const openWith = (message: Message) =>
      askingIn([item(question, 0)], { queue: [{ id, ...message }], handed: [id] }).length
    assert.strictEqual(openWith(GO_ON), 1)
    assert.strictEqual(openWith({ text: 'SQLite', images: [] }), 0)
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
