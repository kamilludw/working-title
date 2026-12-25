import { assert, describe, it } from '@effect/vitest'
import { type Item, type ItemContent, ItemId } from '../src/shared/domain.ts'
import { askingIn } from '../src/shared/openQuestions.ts'

const item = (content: ItemContent, index: number): Item => ({
  id: ItemId.make(`${index}`),
  status: 'completed',
  content,
})
const asks = { id: 'db', text: 'Which database?', options: [], many: false, open: true, secret: false }

describe('a question that the agent goes on without', () => {
  it('is open until the user says something, not until the app does', () => {
    const question = { _tag: 'AgentMessage', text: 'Which database?', asks: [asks] } as const
    const openAfter = (...said: ReadonlyArray<ItemContent>) => askingIn([question, ...said].map(item)).length
    assert.strictEqual(openAfter({ _tag: 'AgentMessage', text: 'Going on.' }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'Fix what it found.', by: 'check' }), 1)
    assert.strictEqual(openAfter({ _tag: 'UserMessage', text: 'SQLite' }), 0)
  })
})
