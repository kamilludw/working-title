import { describe, expect, it } from 'vitest'
import { foldWork, isWork, keyOf, piecesOf } from '../src/renderer/finishedWork.ts'
import { endOfTurn, type Row, summaryOf, toRows } from '../src/renderer/rows.ts'
import { type Item, type ItemContent, ItemId } from '../src/shared/domain.ts'

const MINUTE = 60_000
const item = (id: string, content: ItemContent, at?: number, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(id),
  status,
  content,
  ...(at !== undefined && { at }),
})
const asks = (id: string, by?: 'keepGoing' | 'check') => item(id, { _tag: 'UserMessage', text: id, ...(by && { by }) })
const says = (id: string, at?: number, text = id) => item(id, { _tag: 'AgentMessage', text }, at)
const runs = (id: string, at?: number) => item(id, { _tag: 'Command', command: id, output: '' }, at)
const fails = (id: string) => item(id, { _tag: 'Command', command: id, output: '' }, undefined, 'failed')
const changes = (id: string, ...paths: ReadonlyArray<string>) =>
  item(id, { _tag: 'FileChange', changes: paths.map((path) => ({ path, kind: 'update', diff: '' })) })

const fold = (items: ReadonlyArray<Item>, opened: ReadonlyArray<string> = []) => {
  const pieces = piecesOf(toRows(items))
  return foldWork(items, pieces, new Set(pieces.map(keyOf)), new Set(opened))
}
/** A line with what is in it in brackets, and `+` when it is open. */
const told = (rows: ReadonlyArray<Row>) =>
  rows.map((row) => {
    const ids = row.items.map(({ id }) => id).join(' ')
    return isWork(row) ? `${row.isOpen ? '+' : ''}[${ids}]` : ids
  })
const STEPS = [runs('a'), says('b'), fails('c')]
const next = asks('next')

describe('finished work', () => {
  it('folds to one line above its last reply, but never in the newest piece', () => {
    const items = [asks('ask'), ...STEPS, says('reply'), runs('after')]
    expect(told(fold(items))).toEqual(['ask', 'a', 'b', 'c', 'reply', 'after'])
    expect(told(fold([...items, next]))).toEqual(['ask', '[a b c]', 'reply', 'after', 'next'])
    expect(told(foldWork([...items, next], piecesOf(toRows([...items, next])), new Set(), new Set()))).toEqual([
      'ask',
      'a',
      'b',
      'c',
      'reply',
      'after',
      'next',
    ])
  })
  it('has its rows after it once something in it is open', () => {
    const items = [asks('ask'), ...STEPS, says('reply'), next]
    expect(told(fold(items, ['b']))).toEqual(['ask', '+[a b c]', 'a', 'b', 'c', 'reply', 'next'])
  })
  it('leaves fewer than three rows as they are', () => {
    expect(told(fold([asks('ask'), runs('a'), runs('b'), says('c'), says('reply'), next]))).toEqual([
      'ask',
      'a b',
      'c',
      'reply',
      'next',
    ])
  })
  it('keeps in sight what the user has to know, between two lines', () => {
    const question = { id: 'q', text: 'Which?', options: [], many: false, open: true, secret: false }
    const more = [runs('d'), says('e'), fails('f')]
    for (const stays of [
      item('it', { _tag: 'AgentMessage', text: 'Which?', asks: [question] }),
      item('it', { _tag: 'AgentMessage', text: 'Go on?', replies: ['Yes'] }),
      says('it', undefined, 'x'.repeat(600)),
      says('it', undefined, 'Fine.\n```findings\n[]\n```'),
      item('it', { _tag: 'Findings', findings: [] }),
      item('it', { _tag: 'Proposal', text: 'x' }),
      item('it', { _tag: 'Answers', answers: [] }),
      item('it', { _tag: 'Notice', text: 'x' }),
      item('it', { _tag: 'LeftOut', lines: ['x'] }),
      item('it', { _tag: 'Examples', rows: [] }),
      item('it', { _tag: 'BugSearch', find: null }),
      item('it', { _tag: 'Slept', from: 0, until: 1 }),
      item('it', { _tag: 'UserMessage', text: 'x', during: true }),
      item('it', { _tag: 'Check', command: 'x', output: '' }, undefined, 'failed'),
      item('it', { _tag: 'Command', command: 'x', output: '' }, undefined, 'running'),
    ])
      expect(told(fold([asks('ask'), ...STEPS, stays, ...more, says('reply'), next]))).toEqual([
        'ask',
        '[a b c]',
        'it',
        '[d e f]',
        'reply',
        'next',
      ])
  })
  it('folds what it doesn’t know, as a tool', () => {
    const unknown = item('new', { _tag: 'Workflow' } as unknown as ItemContent)
    const [, line] = fold([asks('ask'), runs('a'), says('b'), unknown, says('reply'), next])
    expect(line && told([line])).toEqual(['[a b new]'])
    expect(line && summaryOf(line.items)).toBe('Ran 1 command, used 1 tool')
  })
  it('keeps a text after which the agent rested, but not one after which it thought', () => {
    const hidden = item('hidden', { _tag: 'Reasoning', text: '' }, 11)
    const items = (...between: ReadonlyArray<Item>) => [
      asks('ask'),
      ...STEPS,
      says('b2', 10),
      ...between,
      runs('d', 10 + 2 * MINUTE),
      says('reply'),
      next,
    ]
    expect(told(fold(items()))).toEqual(['ask', '[a b c]', 'b2', 'd', 'reply', 'next'])
    expect(told(fold(items(hidden)))).toEqual(['ask', '[a b c b2 d]', 'reply', 'next'])
  })
  it('takes all rounds of a run for one piece of work', () => {
    const passed = item('check', { _tag: 'Check', command: 'x', output: '' })
    const run = [asks('ask'), runs('a'), says('b'), passed, asks('round', 'keepGoing'), fails('c'), says('reply')]
    expect(told(fold([...run, passed]))).toHaveLength(8)
    expect(told(fold([...run, next]))).toEqual(['ask', '[a b check round c]', 'reply', 'next'])
    expect(told(fold([...run, asks('fix', 'check'), next]))).toEqual([
      'ask',
      '[a b check round c]',
      'reply',
      'fix',
      'next',
    ])
  })
  it('says how long it took, up to what is below it', () => {
    const took = (from: number | undefined, to: number | undefined, ...end: ReadonlyArray<Item>) =>
      fold([asks('ask'), runs('a', from), says('b', from), fails('c'), says('reply', to), ...end, next])
        .filter(isWork)
        .map((work) => work.took)
    expect(took(0, 47 * MINUTE)).toEqual([47 * MINUTE])
    expect(took(0, MINUTE - 1)).toEqual([null])
    expect(took(undefined, MINUTE)).toEqual([null])
    // The next message can come much later.
    const stopped = [
      asks('ask'),
      runs('a', 0),
      fails('b'),
      runs('c', MINUTE),
      item('later', { _tag: 'UserMessage', text: 'x' }, 99 * MINUTE),
    ]
    expect(
      fold(stopped)
        .filter(isWork)
        .map((work) => work.took),
    ).toEqual([MINUTE])
  })
  it('counts files that were changed, and subagents', () => {
    const subagent = item('s', { _tag: 'Subagent', name: 'x', prompt: '', steps: [], result: '' })
    const failed = { ...changes('no', 'z.ts'), status: 'failed' } as const
    expect(summaryOf([runs('a'), changes('b', 'x.ts', 'y.ts'), changes('c', 'x.ts'), failed, subagent])).toBe(
      'Ran 1 command, changed 2 files, started 1 subagent',
    )
    expect(summaryOf([says('a'), says('b')])).toBe('Worked')
  })
  it('loses nothing of a long chat, and hides nothing that stays', () => {
    let seed = 7
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    const kinds: ReadonlyArray<(id: string) => Item> = [
      (id) => asks(id),
      (id) => asks(id, 'keepGoing'),
      (id) => asks(id, 'check'),
      (id) => says(id, random(9) * MINUTE),
      (id) => says(id, undefined, 'x'.repeat(random(1200))),
      ...Array.from({ length: 5 }, () => (id: string) => runs(id)),
      (id) => fails(id),
      (id) => changes(id, id),
      (id) => item(id, { _tag: 'Reasoning', text: random(2) ? 'x' : '' }),
      (id) => item(id, { _tag: 'Notice', text: 'x' }, undefined, random(2) ? 'failed' : 'completed'),
      (id) => item(id, { _tag: 'Proposal', text: 'x' }),
      (id) => item(id, { _tag: 'LeftOut', lines: ['x'] }),
    ]
    const items = Array.from({ length: 5_000 }, (_, at) => (kinds[random(kinds.length)] ?? asks)(`${at}`))
    const all = toRows(items).flatMap(({ items }) => items)
    const rows = fold(items)
    const lines = rows.filter(isWork)
    expect(lines.length).toBeGreaterThan(50)
    expect(rows.flatMap(({ items }) => items)).toEqual(all)
    const hidden = lines.flatMap(({ items }) => items)
    for (const { content } of hidden) {
      expect(['Notice', 'Proposal', 'LeftOut']).not.toContain(content._tag)
      if (content._tag === 'UserMessage') expect(content.by).toBe('keepGoing')
      if (content._tag === 'AgentMessage') expect(content.text.length).toBeLessThan(600)
    }
    const opened = fold(
      items,
      hidden.map(({ id }) => id),
    )
    expect(opened.filter((row) => !isWork(row))).toEqual(toRows(items))
  })
})

describe('what others got', () => {
  const gives = (id: string, what: 'comment' | 'issue', more: object = {}, at?: number) =>
    item(id, { _tag: 'Sent', what, on: 'shop#1', text: id, ...more }, at)

  it('is one line with what comes right after, below the steps between them', () => {
    const rows = toRows([
      runs('a'),
      gives('1', 'issue'),
      runs('b'),
      gives('2', 'issue'),
      gives('3', 'comment'),
      runs('c'),
    ])
    expect(told(rows)).toEqual(['a b', '1 2 3', 'c'])
    expect(told(toRows([says('x'), gives('1', 'issue'), runs('b'), gives('2', 'issue')]))).toEqual(['x', 'b', '1 2'])
    expect(told(toRows([gives('1', 'issue'), fails('b'), gives('2', 'issue')]))).toEqual(['1', 'b', '2'])
    expect(told(toRows([gives('1', 'issue'), runs('b'), says('x')]))).toEqual(['1', 'b', 'x'])
  })

  it('stays in sight when the work is folded', () => {
    const items = [asks('ask'), ...STEPS, gives('1', 'issue'), runs('d'), says('e'), fails('f'), says('reply'), next]
    expect(told(fold(items))).toEqual(['ask', '[a b c]', '1', '[d e f]', 'reply', 'next'])
  })

  it('is counted by what it is', () => {
    const issues = ['1', '2', '3'].map((id) => gives(id, 'issue'))
    expect(summaryOf(issues)).toBe('Wrote 3 issues')
    expect(summaryOf([...issues, gives('4', 'comment')])).toBe('Wrote 3 issues, 1 comment')
    expect(summaryOf([gives('4', 'comment', { how: 'edited' })])).toBe('Edited 1 comment')
  })

  it('belongs to the turn that ended just before', () => {
    const rows = toRows([says('reply', 1), gives('1', 'comment', {}, 5), says('later', 9)])
    expect(endOfTurn(rows, 2)).toBe(1)
  })
})
