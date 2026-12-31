import { RegistryContext } from '@effect/atom-react'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { finderFor } from '../src/renderer/finding.ts'
import { RowView } from '../src/renderer/ItemView.tsx'
import { type Item, type ItemContent, ItemId, type ItemStatus, ThreadId } from '../src/shared/domain.ts'
import { REVIEW_TOOL } from '../src/shared/secondOpinion.ts'
import { SUMMARISED, WAITING } from '../src/shared/transcript.ts'

// It needs a window.
vi.mock('../src/renderer/Diagram.tsx', () => ({ Diagram: ({ code }: { code: string }) => code }))
vi.mock('../src/renderer/MessageActions.tsx', () => ({ MessageActions: () => null }))

const registry = AtomRegistry.make()
/** An opened item. */
const htmlOf = (item: Item, ...others: ReadonlyArray<Item>) => {
  const row = { key: item.id, items: [item, ...others] } as const
  const props = {
    row,
    threadId: ThreadId.make('t'),
    working: false,
    late: false,
    revealed: item.id,
    looked: 0,
    keep: () => {},
  }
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
const examples: ItemContent = {
  _tag: 'Examples',
  rows: [
    { label: '3 pens', before: '1', now: '2' },
    { label: '4 pens', before: '1', now: '1' },
    { label: 'No pens', before: '1', now: { fails: 'x' } },
  ],
}
const errand = { _tag: 'UserMessage', by: 'check', text: 'The check failed.' } as const
const workflow: ItemContent = {
  _tag: 'Workflow',
  name: 'Review-changes',
  phases: [
    {
      name: null,
      failed: [{ name: 'auth', why: 'Refused' }],
      running: [{ name: 'store', since: 5, now: 'pnpm test' }],
      waiting: ['menu'],
      done: ['queue', 'ports'],
      stopped: [],
    },
  ],
}
const shortened: ItemContent = {
  _tag: 'Notice',
  text: SUMMARISED.claude,
  summary: { text: '1. Request:\n   Move it to **SQLite**', keptLast: true },
}
const change = { path: 'a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-failed\n+Change' } as const
it.each<[word: string, count: number, status: ItemStatus, content: ItemContent]>([
  ['failed', 1, 'failed', command],
  ['failed', 1, 'failed', { ...command, wrong: 'tests' }],
  ['stopped', 1, 'interrupted', command],
  ['declined', 1, 'declined', command],
  ['running', 1, 'running', command],
  ['make', 1, 'completed', command],
  ['passed', 2, 'completed', { ...command, says: 'See what passed', output: '1 passed' }],
  ['make', 2, 'completed', { ...command, says: 'Make it' }],
  ['failed', 1, 'failed', { _tag: 'FileChange', changes: [change] }],
  ['change', 1, 'completed', { _tag: 'FileChange', changes: [change] }],
  ['check', 1, 'completed', check],
  ['passed', 1, 'completed', check],
  ['waiting', 1, 'running', { ...check, output: WAITING }],
  ['pens', 3, 'completed', examples],
  ['fails', 1, 'completed', examples],
  ['same', 0, 'completed', examples],
  ['before', 0, 'completed', examples],
  ['check', 1, 'completed', errand],
  ['reach', 0, 'failed', errand],
  [
    'subagent',
    1,
    'completed',
    { _tag: 'Subagent', name: 'Look', prompt: 'You are a subagent.', steps: [], result: '' },
  ],
  ['look', 1, 'completed', { _tag: 'Subagent', name: 'Look', prompt: '', steps: [], result: '' }],
  ['review', 1, 'running', workflow],
  ['auth', 1, 'running', workflow],
  ['refused', 1, 'running', workflow],
  ['pnpm', 1, 'running', workflow],
  ['queue', 1, 'running', workflow],
  ['menu', 0, 'running', workflow],
  ['done', 0, 'running', workflow],
  ['waiting', 0, 'running', workflow],
  ['broke', 1, 'failed', { ...workflow, error: 'It broke' }],
  ['file', 1, 'completed', { _tag: 'FilesRestored', to: 'fix the file', changes: [change] }],
  ['back', 0, 'completed', { _tag: 'FilesRestored', to: null, changes: [change] }],
  ['free up', 1, 'completed', shortened],
  ['sqlite', 1, 'completed', shortened],
  ['word for word', 0, 'completed', shortened],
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

it('finds nothing in a call for a review that its line stands for, but in one that failed', () => {
  const content = { _tag: 'Tool', name: `hearthside · ${REVIEW_TOOL}`, input: '', output: 'parseOrder' } as const
  const item = (status: ItemStatus): Item => ({ id: ItemId.make('a'), status, content })
  const count = (status: ItemStatus) => finderFor('parseOrder').lookIn([item(status)]).count
  expect([count('running'), count('completed'), count('failed')]).toEqual([0, 0, 1])
})

it.each<ItemStatus>(['running', 'completed', 'failed', 'declined'])(
  'says what a command is for instead of its text (%s)',
  (status) => {
    const summary = (content: ItemContent) =>
      /<summary.*?<\/summary>/.exec(htmlOf({ id: ItemId.make('a'), status, content }))?.[0]
    expect(summary({ ...command, says: 'Build it' })).toContain('>Build it</span>')
    expect(summary({ ...command, says: 'Build it' })).not.toContain('make')
    expect(summary(command)).toContain('>make</code>')
  },
)

it('says how long a subagent has been at work from its first minute on, but not once it is over', () => {
  const html = (status: ItemStatus, minutes: number, more: object = {}) => {
    const content = { _tag: 'Subagent', name: 'Look', prompt: '', steps: [], result: '', ...more } as const
    return htmlOf({ id: ItemId.make('a'), status, content, at: Date.now() - minutes * 60_000 })
  }
  expect(html('running', 41.5)).toContain('>41 min</span>')
  expect(html('running', 41.5, { model: 'Haiku 5.5' })).toContain('>Haiku 5.5 · 41 min</span>')
  expect(html('running', 0.5)).not.toContain(' min<')
  expect(html('interrupted', 41, { model: 'Haiku 5.5' })).toContain('>Haiku 5.5</span>')
})

it('says it too among several that are open', () => {
  const [one, other] = ['a', 'b'].map((id): Item => {
    return { id: ItemId.make(id), status: 'completed', content: { ...command, says: `Build ${id}` } }
  })
  if (!one || !other) throw new Error('Not there')
  const html = htmlOf(one, other)
  for (const text of ['Ran 2 commands', '>Build a</span>', '>Build b</span>']) expect(html).toContain(text)
})

it('keeps the lines and formulas of a thought', () => {
  const text = 'Title: a\nRisk: \\(x_i\\)'
  const html = htmlOf({ id: ItemId.make('a'), status: 'completed', content: { _tag: 'Reasoning', text } })
  expect(html).toMatch(/Title: a<br\/>\s*Risk: /)
  expect(html).toContain('\\(x_i\\)')
})

it('says of a command what went wrong in it, where that is known', () => {
  const item = (wrong?: 'tests' | 'errors'): Item => ({
    id: ItemId.make('a'),
    status: 'failed',
    content: { ...command, output: '', ...(wrong && { wrong }) },
  })
  expect(htmlOf(item('tests'))).toContain('text-bad">tests failed<')
  expect(htmlOf(item('errors'))).toContain('text-bad">errors found<')
  expect(htmlOf(item())).toContain('text-bad">failed<')
})

it('says that a change has no diff to show, and that a new file is empty', () => {
  const html = (more: object) => {
    const changes = [{ path: 'a.png', kind: 'add' as const, diff: '', ...more }]
    return htmlOf({ id: ItemId.make('a'), status: 'completed', content: { _tag: 'FileChange', changes } })
  }
  expect(html({ lacksDiff: true })).toContain(' (no diff)<')
  expect(html({})).toContain(' (empty)<')
})
