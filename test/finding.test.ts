import { RegistryContext } from '@effect/atom-react'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { finderFor } from '../src/renderer/finding.ts'
import { RowView } from '../src/renderer/ItemView.tsx'
import { type Item, type ItemContent, ItemId, type ItemStatus, ThreadId } from '../src/shared/domain.ts'
import { WAITING } from '../src/shared/transcript.ts'

// It needs a window.
vi.mock('../src/renderer/Diagram.tsx', () => ({ Diagram: ({ code }: { code: string }) => code }))
vi.mock('../src/renderer/MessageActions.tsx', () => ({ MessageActions: () => null }))

const registry = AtomRegistry.make()
/** An opened item. */
const htmlOf = (item: Item) => {
  const row = { key: item.id, items: [item] } as const
  const props = { row, threadId: ThreadId.make('t'), working: false, revealed: item.id, keep: () => {} }
  return renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(RowView, props)))
}
/** Its text, without what `rangesIn` leaves out. */
const pageOf = (item: Item) => {
  let [page, depth] = ['', 0]
  for (const [, end, attributes, text] of htmlOf(item).matchAll(/<(\/?)\w+((?:"[^"]*"|[^>"])*)>([^<]*)/g)) {
    if (end) depth = Math.max(0, depth - 1)
    else if (!attributes?.endsWith('/') && (depth > 0 || attributes?.includes('data-repeated="true"'))) depth++
    if (depth === 0) page += text
  }
  return page.toLowerCase()
}

const command = { _tag: 'Command', command: 'make', output: 'failed, stopped, declined, running' } as const
const check = { _tag: 'Check', command: 'make', output: 'Check failed: 2 passed' } as const
const errand = { _tag: 'UserMessage', by: 'check', text: 'The check failed.' } as const
const change = { path: 'a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-failed\n+Change' } as const
it.each<[word: string, count: number, status: ItemStatus, content: ItemContent]>([
  ['failed', 1, 'failed', command],
  ['stopped', 1, 'interrupted', command],
  ['declined', 1, 'declined', command],
  ['running', 1, 'running', command],
  ['make', 1, 'completed', command],
  ['failed', 1, 'failed', { _tag: 'FileChange', changes: [change] }],
  ['change', 1, 'completed', { _tag: 'FileChange', changes: [change] }],
  ['check', 1, 'completed', check],
  ['passed', 1, 'completed', check],
  ['waiting', 1, 'running', { ...check, output: WAITING }],
  ['check', 1, 'completed', errand],
  ['reach', 0, 'failed', errand],
  [
    'subagent',
    1,
    'completed',
    { _tag: 'Subagent', name: 'Look', prompt: 'You are a subagent.', steps: [], result: '' },
  ],
  ['look', 1, 'completed', { _tag: 'Subagent', name: 'Look', prompt: '', steps: [], result: '' }],
  ['file', 1, 'completed', { _tag: 'FilesRestored', to: 'fix the file', changes: [change] }],
  ['back', 0, 'completed', { _tag: 'FilesRestored', to: null, changes: [change] }],
  ['skipped', 1, 'completed', { _tag: 'Answers', answers: [{ question: 'Which are skipped?', answer: null }] }],
  [
    'skipped',
    2,
    'completed',
    { _tag: 'Answers', answers: [{ question: 'Which are skipped?', answer: 'Skipped ones' }] },
  ],
])('finds “%s” %i times, as often as it can mark it (%s)', (word, count, status, content) => {
  const item: Item = { id: ItemId.make('a'), status, content }
  expect(finderFor(word).lookIn([item]).count).toBe(count)
  expect(pageOf(item).split(word).length - 1).toBe(count)
})

it('keeps the lines and formulas of a thought', () => {
  const text = 'Title: a\nRisk: \\(x_i\\)'
  const html = htmlOf({ id: ItemId.make('a'), status: 'completed', content: { _tag: 'Reasoning', text } })
  expect(html).toMatch(/Title: a<br\/>\s*Risk: /)
  expect(html).toContain('\\(x_i\\)')
})
