import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { saidIn } from '../src/backend/handOver.ts'
import { decode, encode, figuresIn } from '../src/renderer/figures.ts'
import { nthOf, termFor } from '../src/renderer/finding.ts'
import { markFigures } from '../src/renderer/markFigures.ts'
import { sourceOf } from '../src/renderer/sources.ts'
import { type Item, type ItemContent, ItemId, type ThreadEvent, ThreadId } from '../src/shared/domain.ts'
import { apply, empty } from '../src/shared/transcript.ts'

const numbers = (text: string) => figuresIn(text).map(encode)

describe('the numbers of a text', () => {
  it('are compared without commas and zeros at the end', () => {
    expect(numbers('1,873 and 1873, 20,418.50 or 5,000.')).toEqual(['1873', '1873', '20418.5', '5000'])
  })
  it('have their unit', () => {
    expect(numbers('1,873ms, 12%, 1.8 GB and 4 of them')).toEqual(['1873ms', '12%', '1.8gb', '4'])
  })
  it('are those of a row of values', () => {
    expect(numbers('ab,1873,20418')).toEqual(['1873', '20418'])
    expect(numbers('| 412 | 1873 | 20418 |')).toEqual(['412', '1873', '20418'])
  })
  it('are not what only names something', () => {
    for (const text of [
      '2026-03-14',
      '14.03.2026',
      '14:02:55',
      'v1.2345',
      '1.2.3456',
      'ADPLAT-1234',
      '#1234',
      'PR 1234',
      'pull request 1234',
      'issue 1234',
      'cart.ts:1234',
      'line 1234',
      'src/1234/a',
      'a_1234',
      '1234abcdef',
      'b1234',
      '0412',
    ])
      expect(numbers(text), text).toEqual([])
  })
})

const marked = (text: string) =>
  [
    ...renderToStaticMarkup(
      createElement(Markdown, { remarkPlugins: [remarkGfm, markFigures], children: text }),
    ).matchAll(/<data value="(.*?)" data-others="(.*?)">(.*?)<\/data>/g),
  ].map(([, value, others, shown]) => ({ value, others, shown }))

describe('the numbers of an answer', () => {
  it('are marked where they can have a source', () => {
    expect(marked('We had **1,873** visits, 412 of them new.')).toEqual([
      { value: '1873', others: '412', shown: '1,873' },
    ])
    expect(marked('Only 412, 7 and 12.')).toEqual([])
  })
  it('count with the others of their table row', () => {
    expect(marked('| day | a | b | c |\n|-|-|-|-|\n| Mon | 412 | 1,873 | 20,418 |')).toEqual([
      { value: '412', others: '1873 20418', shown: '412' },
      { value: '1873', others: '412 20418', shown: '1,873' },
      { value: '20418', others: '412 1873', shown: '20,418' },
    ])
  })
  it('are never years, links or code', () => {
    expect(marked('In 2026 and 2027, `1873`, [1873](https://a.b/1873), https://a.b/1873\n\n```\n1873\n```')).toEqual([])
    expect(marked('**ab**1873 and `x`1873')).toEqual([])
  })
  it('leave the text as it was', () => {
    const text = 'So **1,873 of 20,418**, *9,412*.'
    const html = (plugins: ReadonlyArray<typeof markFigures>) =>
      renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [...plugins], children: text }))
    expect(html([markFigures]).replace(/<\/?data.*?>/g, '')).toBe(html([]))
  })
})

const item = (id: string, content: ItemContent, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(id),
  status,
  content,
})
const ran = (id: string, output: string, command = 'psql') => item(id, { _tag: 'Command', command, output })
const said = (id: string, text: string) => item(id, { _tag: 'AgentMessage', text })
const answer = said('answer', '1,873')
const find = (items: ReadonlyArray<Item>, figure: string, ...others: ReadonlyArray<string>) => {
  const found = sourceOf([...items, answer], answer.id, decode(figure), others.map(decode))
  return found && `${found.item.id}: ${found.shown}`
}

describe('where a number comes from', () => {
  it('is the query, not the file that the agent wrote it to', () => {
    const write = item('write', {
      _tag: 'FileChange',
      changes: [{ path: 'a.md', kind: 'add', diff: '+1,873 visits' }],
    })
    expect(find([ran('query', 'visits\n1873\n'), write, ran('print', '1,873 visits', 'cat a.md')], '1873')).toBe(
      'query: 1873',
    )
    expect(find([write, ran('print', '1,873 visits', 'cat a.md')], '1873')).toBeNull()
  })
  it('is never what somebody wrote first', () => {
    const asked = item('asked', { _tag: 'UserMessage', text: 'Is it 1873?' })
    for (const first of [asked, said('said', 'About 1,873.'), ran('echo', '', 'echo 1873')])
      expect(find([first, ran('print', '1873')], '1873')).toBeNull()
    expect(find([ran('echo', '1873', 'echo 1873')], '1873')).toBeNull()
    const report = item('sub', { _tag: 'Subagent', name: 'a', prompt: '', steps: [], result: '1,873 visits' })
    expect(find([report, ran('print', '1873')], '1873')).toBeNull()
  })
  it('is not in a row of values that the agent wrote', () => {
    for (const row of ['mon,1873,204', '[1873,204]', '1873,204,33']) {
      const write = item('write', { _tag: 'FileChange', changes: [{ path: 'a.csv', kind: 'add', diff: `+${row}` }] })
      expect(find([write, ran('print', row, 'cat a.csv')], '1873'), row).toBeNull()
    }
  })
  it('is also what the app got from an example, but not what the agent calls it', () => {
    const examples = (label: string, before: string) =>
      item('e', { _tag: 'Examples', rows: [{ label, before, now: '9' }] })
    expect(find([examples('Rows', '1873 rows')], '1873')).not.toBeNull()
    expect(find([examples('1873 rows', 'ok')], '1873')).toBeNull()
  })
  it('is not in what is still running, or after the answer', () => {
    expect(find([{ ...ran('a', '1873'), status: 'running' }], '1873')).toBeNull()
    expect(sourceOf([answer, ran('a', '1873')], answer.id, decode('1873'), [])).toBeNull()
    expect(sourceOf([ran('a', '1873')], answer.id, decode('1873'), [])).toBeNull()
  })
  it('is not in what a command printed after somebody wrote it', () => {
    const server = item('server', { _tag: 'Command', command: 'npm run dev', output: '' }, 'running')
    const grown = { ...server, content: { ...server.content, output: 'limit 1873' } } as Item
    const edit = item('edit', {
      _tag: 'FileChange',
      changes: [{ path: 'a.ts', kind: 'update', diff: '+const LIMIT = 1873' }],
    })
    const [printed, ended] = [
      { _tag: 'ItemDelta', itemId: server.id, text: 'limit 1873' },
      { _tag: 'ItemUpserted', item: { ...grown, status: 'completed' } },
    ] as const
    const put = (it: Item) => ({ _tag: 'ItemUpserted', item: it }) as const
    const look = ran('look', 'nothing')
    const after = (...events: ReadonlyArray<ThreadEvent>) =>
      sourceOf(events.reduce(apply, empty).items, answer.id, decode('1873'), [])?.item.id ?? null
    // At its end, or as it went on after its turn, which counts as an end.
    expect(after(put(server), put(edit), ended, put(answer))).toBeNull()
    expect(after(put(server), put({ ...server, status: 'completed' }), put(edit), printed, put(answer))).toBeNull()
    expect(after(put(server), put(edit), printed, ended, put(answer))).toBeNull()
    expect(after(put(server), put(answer), ended)).toBeNull()
    // Before that, also beside something else.
    expect(after(put(server), printed, put(edit), ended, put(answer))).toBe('server')
    expect(after(put(server), put(look), ended, put(edit), put(answer))).toBe('server')
  })
  it('is only that number', () => {
    for (const line of ['18735', '1.1873', '1,873,000', '1873.5', '2026-1873', 'id-1873', '1:1873'])
      expect(find([ran('a', line)], '1873'), line).toBeNull()
    for (const line of ['1873', '1,873', '1873.0', 'n=1873', '(1,873)', '"n": 1873,', 'a,1873,b'])
      expect(find([ran('a', line)], '1873'), line).toBe(`a: ${line}`)
    expect(find([ran('a', 'took 1873 kb')], '1873ms')).toBeNull()
    expect(find([ran('a', 'took 1873ms')], '1873')).toBe('a: took 1873ms')
  })
  it('needs two others of its line for a number that is everywhere', () => {
    const table = ran('a', '412\n2026-03-14 | 412 | 1873 | 20418\n')
    expect(find([table], '412')).toBeNull()
    expect(find([table], '412', '1873')).toBeNull()
    expect(find([table], '412', '1873', '20418')).toBe('a: 2026-03-14 | 412 | 1873 | 20418')
    expect(find([table], '5000')).toBeNull()
  })
  it('is the line that shares most, then the oldest', () => {
    const outputs = [ran('a', '1873'), ran('b', '1873 412'), ran('c', '1873 412')]
    expect(find(outputs, '1873')).toBe('a: 1873')
    expect(find(outputs, '1873', '412')).toBe('b: 1873 412')
  })
  it('is not the number of a line, or a place in a diff', () => {
    expect(find([ran('a', '  1872\tone\n  1873\ttwo\n')], '1873')).toBeNull()
    expect(find([ran('a', '@@ -1873,4 +1873,5 @@')], '1873')).toBeNull()
    expect(find([ran('a', '1873\tvisits')], '1873')).toBe('a: 1873\tvisits')
  })
  it('is not in what a progress line said before its end', () => {
    const progress = Array.from({ length: 5_000 }, (_, at) => `\r${at} of 9000`).join('')
    expect(find([ran('a', `${progress}\rdone`)], '1873')).toBeNull()
    expect(find([ran('a', `${progress}\r1873 done`)], '1873')).toBe('a: 1873 done')
  })
  it('is still found once a fork is merged, also when another step began before it was printed', () => {
    const items = [{ ...ran('a', '1873'), until: ItemId.make('b') }, ran('b', 'x'), answer]
    const at = { id: answer.id, items }
    const merged = { id: ItemId.make(`fork/${answer.id}`), items: saidIn(ThreadId.make('fork'), items) }
    for (const { id, items } of [at, merged]) expect(sourceOf(items, id, decode('1873'), [])?.shown).toBe('1873')
  })
  it('is cut to what is around the number', () => {
    const found = sourceOf(
      [ran('a', `${'x '.repeat(9_000)}1873${' y'.repeat(9_000)}`), answer],
      answer.id,
      decode('1873'),
      [],
    )
    expect(found?.shown).toHaveLength(200)
    expect(found?.shown.slice(found.number.start, found.number.end)).toBe('1873')
    expect(found?.isCut).toEqual({ before: true, after: true })
  })
  it('names the place of its line, also when the text is there more than once', () => {
    const output = ran('a', '11873\n\u001b[1m1873\u001b[0m\n1873\n', 'psql')
    const found = sourceOf([output, answer], answer.id, decode('1873'), [])
    if (!found) throw new Error('Not found')
    expect(termFor(output, found.shown)).toBe('1873')
    expect(nthOf(output, found.shown, found.rest)).toBe(1)
  })
})
