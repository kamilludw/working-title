import { describe, expect, it } from 'vitest'
import { finderFor, termFor } from '../src/renderer/finding.ts'
import { filesMatching, mentionAt, mentionFile, putFiles } from '../src/renderer/mentions.ts'
import { lineOf, ownMessage, summaryOf, toRows } from '../src/renderer/rows.ts'
import { diffLines } from '../src/shared/diffLines.ts'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'

const item = (id: string, content: ItemContent, status: ItemStatus = 'completed'): Item => ({
  id: ItemId.make(id),
  status,
  content,
})
const run = (id: string, status?: ItemStatus) => item(id, { _tag: 'Command', command: id, output: '' }, status)
const tool = (id: string, name: string) => item(id, { _tag: 'Tool', name, input: '', output: '' })
const thinks = (id: string, status?: ItemStatus) => item(id, { _tag: 'Reasoning', text: id }, status)
const says = (id: string, text: string) => item(id, { _tag: 'AgentMessage', text })

describe('@ mentions', () => {
  it('begin at a word, and end at the caret', () => {
    expect(mentionAt('@', 1)).toEqual({ from: 0, query: '' })
    expect(mentionAt('see (@src/a', 11)).toEqual({ from: 5, query: 'src/a' })
    expect(mentionAt('see @src here', 6)).toEqual({ from: 4, query: 's' })
    for (const text of ['me@example', '@a b', 'a']) expect(mentionAt(text, text.length)).toBeNull()
  })
  it('become a path that is one word to the agent', () => {
    const at = { from: 4, query: 'th' }
    expect(mentionFile('see @th now', at, 'a/Thread.ts')).toEqual({ text: 'see a/Thread.ts now', caret: 16 })
    expect(mentionFile('see @th', at, 'my notes.md').text).toBe('see "my notes.md" ')
  })
  it('are what dropped files become, as words of their own', () => {
    expect(putFiles('see', { from: 3, to: 3 }, ['a.ts', '/tmp/my log.txt'])).toEqual({
      text: 'see a.ts "/tmp/my log.txt" ',
      caret: 27,
    })
    expect(putFiles('(this)', { from: 1, to: 5 }, ['a.ts']).text).toBe('(a.ts )')
  })
  it('find the file by its name before its folders, in no time among 50,000', () => {
    const files = Array.from({ length: 50_000 }, (_, i) => `apps/service-${i % 100}/src/modules/part-${i}/handler.ts`)
    const all = ['thread/view/index.ts', 'src/renderer/ThreadView.tsx', ...files, 'src/ThreadViewer.tsx']
    expect(filesMatching(all, 'threadview', 8).slice(0, 2)).toEqual([
      'src/renderer/ThreadView.tsx',
      'src/ThreadViewer.tsx',
    ])
    expect(filesMatching(all, 'service-7/handler', 1)[0]).toMatch(/^apps\/service-7/)
    expect(filesMatching(all, 'zzz', 8)).toEqual([])
    filesMatching(all, 'e', 8)
    const start = process.cpuUsage()
    filesMatching(all, 'e', 8)
    filesMatching(all, 'handler', 8)
    // Generous, and in processor time, for a busy machine: it takes about 15 ms each.
    expect(process.cpuUsage(start).user / 1000).toBeLessThan(300)
  })
})

describe('transcript rows', () => {
  it('fold what succeeded in a row, but keep the rest in sight', () => {
    const rows = toRows([
      says('hi', 'hi'),
      run('a'),
      item('silent', { _tag: 'Reasoning', text: '' }),
      tool('b', 'Read /x'),
      run('bad', 'failed'),
      run('c'),
      run('now', 'running'),
    ])
    expect(rows.map(({ items, key }) => [key, items.length])).toEqual([
      ['hi', 1],
      ['a', 2],
      ['bad', 1],
      ['c', 1],
      ['now', 1],
    ])
  })
  it('fold a thought with the steps around it once it is over', () => {
    const rows = (...items: ReadonlyArray<Item>) => toRows(items).map(({ items }) => items.map(({ id }) => id))
    expect(rows(run('a'), thinks('b'), run('c'))).toEqual([['a', 'b', 'c']])
    expect(rows(thinks('a'), says('b', 'b'))).toEqual([['a'], ['b']])
    expect(rows(run('a'), thinks('b', 'running'))).toEqual([['a'], ['b']])
    expect(rows(run('a'), thinks('b', 'interrupted'))).toEqual([['a'], ['b']])
  })
  it('lead from one of the user’s messages to the next', () => {
    const asks = (id: string) => item(id, { _tag: 'UserMessage', text: id })
    const rows = toRows([
      asks('one'),
      says('a', 'a'),
      item('app', { _tag: 'UserMessage', text: 'Fix it', by: 'check' }),
      says('b', 'b'),
      asks('two'),
    ])
    const from = (at: number) => [ownMessage(rows, at, -1), ownMessage(rows, at, 1)]
    expect(from(0)).toEqual([null, 'two'])
    expect(from(0.5)).toEqual(['one', 'two'])
    expect(from(3)).toEqual(['one', 'two'])
    expect(from(4)).toEqual(['one', null])
    expect(from(4.5)).toEqual(['two', null])
    expect(ownMessage([], -1, 1)).toBeNull()
  })
  it('say what was done', () => {
    const items = [run('a'), run('b'), tool('c', 'Read /x'), tool('d', 'Read /x'), tool('e', 'Grep foo')]
    expect(summaryOf(items)).toBe('Ran 2 commands, read 1 file, searched once')
    expect(summaryOf([tool('a', 'jira · search'), tool('b', 'Skill pdf')])).toBe('Used 2 tools')
    expect(summaryOf([thinks('a'), run('b')])).toBe('Ran 1 command')
    expect(summaryOf([thinks('a'), thinks('b')])).toBe('Thought')
  })
  it('have one line of a thought: the newest, then the first', () => {
    const text = '\n**Looking at `rows.ts`**\n\nIt has __all__ of them.\n\n- Now the *tests*\n\n'
    expect(lineOf(text, 'completed')).toBe('Looking at rows.ts')
    expect(lineOf(text, 'interrupted')).toBe('Looking at rows.ts')
    expect(lineOf(text, 'running')).toBe('Now the *tests*')
    expect(lineOf('…', 'running')).toBe('')
  })
})

describe('diffs', () => {
  const kinds = (kind: Parameters<typeof diffLines>[0], diff: string) => diffLines(kind, diff).map((line) => line.kind)
  it('tell added from removed lines', () => {
    expect(kinds('update', '@@ -1,2 +1,2 @@\n a\n-b\n+c\n')).toEqual(['place', 'same', 'removed', 'added'])
    expect(kinds('update', '-b\n+c')).toEqual(['removed', 'added'])
  })
  it('take a whole file for what it is', () => {
    expect(diffLines('add', '- a list\n\ntext')).toEqual([
      { kind: 'added', text: '+- a list' },
      { kind: 'added', text: '+' },
      { kind: 'added', text: '+text' },
    ])
    expect(kinds('delete', 'text')).toEqual(['removed'])
    expect(kinds('update', '- a list\ntext')).toEqual(['same', 'same'])
    expect(kinds('add', '')).toEqual([])
  })
  it('never take what a new file has for a line that goes', () => {
    expect(kinds('add', '- one\n- two')).toEqual(['added', 'added'])
    expect(kinds('add', 'rm -rf x\n@@ -1 +1 @@\n-old')).toEqual(['added', 'added', 'added'])
    expect(kinds('delete', '+ one\n+ two')).toEqual(['removed', 'removed'])
    expect(kinds('add', '@@ -0,0 +1 @@\n+a')).toEqual(['place', 'added'])
  })
  it('tell the lines of a part without its place', () => {
    expect(kinds('part', ' - a\n - b')).toEqual(['same', 'same'])
    expect(kinds('part', ' a\n+b')).toEqual(['same', 'added'])
  })
})

describe('finding', () => {
  it('looks past case and Markdown, in everything that is shown', () => {
    const items = [
      says('a', 'Use **bold** text, bold text'),
      item('b', { _tag: 'Command', command: 'ls', output: 'BOLD TEXT' }),
      item('c', { _tag: 'FileChange', changes: [{ path: 'bold.ts', kind: 'add', diff: 'x' }] }),
    ]
    const found = finderFor('bold text').lookIn(items)
    expect([0, 1, 2, 3].map(found.matchAt)).toEqual([
      { item: 'a', nth: 0 },
      { item: 'a', nth: 1 },
      { item: 'b', nth: 0 },
      null,
    ])
    expect(found.count).toBe(3)
    expect(finderFor('bold.ts').lookIn(items).count).toBe(1)
    expect(finderFor(' ').lookIn(items).count).toBe(0)
  })
  it('counts what a message of the user’s shows, not how its code is marked', () => {
    const items = [item('a', { _tag: 'UserMessage', text: 'see tests\n```ts\ntsc()\n```' })]
    expect(finderFor('ts').lookIn(items).count).toBe(2)
  })
  it('goes on with what a search in all chats found', () => {
    const said = says('a', 'The **big** ostrich ate a caf\u00e9')
    expect(termFor(said, 'big ostrich')).toBe('big ostrich')
    expect(termFor(said, '"big ostrich"')).toBe('big ostrich')
    expect(termFor(said, 'the ostrich kangaroos')).toBe('ostrich')
    expect(finderFor(termFor(said, 'the cafe') ?? '').lookIn([said]).count).toBe(1)
    expect(termFor(said, 'basket *')).toBeNull()
  })
  it('only looks again in what has changed', () => {
    let reads = 0
    const read = (id: string, output: string) =>
      item(id, {
        _tag: 'Command',
        command: '',
        get output() {
          reads++
          return output
        },
      })
    const [a, b] = [read('a', 'one one'), read('b', 'one')]
    const finder = finderFor('one')
    expect(finder.lookIn([a, b]).count).toBe(3)
    expect(reads).toBe(2)
    const found = finder.lookIn([a, read('b', 'one, one')])
    expect(found.count).toBe(4)
    expect(found.matchAt(3)).toEqual({ item: 'b', nth: 1 })
    expect(reads).toBe(3)
  })
})
