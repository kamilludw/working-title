import { describe, expect, it } from 'vitest'
import { saidIn } from '../src/backend/handOver.ts'
import { type Item, ItemId, QueuedId, type QueuedMessage, ThreadId } from '../src/shared/domain.ts'
import { besideList, linesIn, listNow } from '../src/shared/oneByOne.ts'

const texts = (text: string) => linesIn(text)?.map(({ text }) => text) ?? null

describe('the list in a message', () => {
  it('has each line with what stands before the list', () => {
    expect(linesIn('For each: fix it.\nAdd a test.\n- one\n- two\n')).toEqual([
      { line: 'one', text: 'For each: fix it.\nAdd a test.\n\none' },
      { line: 'two', text: 'For each: fix it.\nAdd a test.\n\ntwo' },
    ])
    expect(texts('\n* one\n\n* two')).toEqual(['one', 'two'])
    expect(texts('+ one\r\n+ two\r\n')).toEqual(['one', 'two'])
  })
  it('can be numbered', () => {
    expect(texts('1. one\n2) two\n10. three')).toEqual(['one', 'two', 'three'])
  })
  it('leaves out the ticked lines, with what is in them', () => {
    expect(texts('- [x] one\n  - in one\n- [ ] two\n- [X] three\n- [ ] four')).toEqual(['two', 'four'])
    expect(texts('- [x] one\n- [ ] two')).toBeNull()
  })
  it('keeps lines further in with the one above them', () => {
    expect(linesIn('- one\n  - in one\n\n    more\n- two\n\ttabbed\n   goes on')).toEqual([
      { line: 'one', text: 'one\n- in one\n\n  more' },
      { line: 'two', text: 'two\n  tabbed\n goes on' },
    ])
    // A blank less than its words begin at is still beside it.
    expect(texts('- one\n - two\n1. three\n  2. four')).toEqual(['one', 'two', 'three', 'four'])
  })
  it('is none with text after it, a single line or none', () => {
    for (const text of [
      '- one\n- two\nThanks',
      '- one\n- two\n\nThanks\n- three',
      '- one',
      'one\ntwo',
      '',
      '-one\n-two',
    ])
      expect(linesIn(text)).toBeNull()
    expect(linesIn('```\n- one\n- two\n```')).toBeNull()
  })
  it('passes over a line that has yet to be written', () => {
    expect(texts('- one\n- two\n-')).toEqual(['one', 'two'])
    expect(texts('- one\n- two\n- [ ] ')).toEqual(['one', 'two'])
  })
})

describe('a line for the whole message', () => {
  it('stands before the list that it ends in, so each line has it', () => {
    expect(besideList('Fix these:\n- one\n- two', 'Tried: x')).toBe('Fix these:\n\nTried: x\n\n- one\n- two')
    expect(besideList('- one\r\n- two', 'Tried: x')).toBe('Tried: x\n\n- one\r\n- two')
    expect(texts(besideList('Fix these:\n- one\n- two', 'Tried: x'))?.[1]).toBe('Fix these:\n\nTried: x\n\ntwo')
  })
  it('stands below any other message', () => {
    expect(besideList('- one\n- two\n\nThanks', 'Tried: x')).toBe('- one\n- two\n\nThanks\n\nTried: x')
    expect(besideList('one', 'Tried: x')).toBe('one\n\nTried: x')
  })
})

describe('how far a list is', () => {
  const user = (id: string, more: object = {}, text = id): Item => ({
    ...{ id: ItemId.make(id), status: 'completed' },
    content: { _tag: 'UserMessage', text, ...more },
  })
  const part = (at: number, done = false, id = 'l') => ({
    list: { id, at, line: `line ${at}`, ...(done && { done: true as const }) },
  })
  const waits = (at: number, id = 'l'): QueuedMessage => ({
    ...{ id: QueuedId.make(`${id}${at}`), text: `long ${at}`, images: [] },
    ...part(at, false, id),
  })
  const marks = (...args: Parameters<typeof listNow>) => {
    const list = listNow(...args)
    return list && [...list.begun.map(({ mark }) => mark), `of ${list.of}`]
  }

  it('says which are done, which one is on and which failed', () => {
    const items = [user('a', part(0, true)), user('b', part(1))]
    expect(listNow(items, [waits(2)], true)).toEqual({
      begun: [
        { line: 'line 0', mark: 'done' },
        { line: 'line 1', mark: 'running' },
      ],
      of: 3,
    })
    expect(marks(items, [waits(2)], false)).toEqual(['done', 'failed', 'of 3'])
    // Something else is on.
    expect(marks([...items, user('hm')], [waits(2)], true)).toEqual(['done', 'failed', 'of 3'])
    // It goes on with the line, by itself or by a click.
    expect(marks([...items, user('Go on where you stopped.')], [waits(2)], true)).toEqual(['done', 'running', 'of 3'])
    expect(marks([...items, user('b', part(1, true))], [waits(2)], false)).toEqual(['done', 'done', 'of 3'])
  })
  it('is not said in a chat that its fork is merged into', () => {
    const merged = saidIn(ThreadId.make('fork'), [user('a', part(0, true)), user('b', part(1))])
    expect(listNow(merged, [], false)).toBeNull()
    expect(marks(merged, [waits(0, 'own'), waits(1, 'own')], false)).toEqual(['of 2'])
  })
  it('is there before its first line goes', () => {
    expect(marks([user('a')], [waits(0), waits(1)], true)).toEqual(['of 2'])
    expect(marks([user('a')], [], false)).toBeNull()
  })
  it('is gone with the next message once none waits', () => {
    const items = [user('a', part(0, true)), user('b', part(1, true))]
    expect(marks(items, [], false)).toEqual(['done', 'done', 'of 2'])
    expect(marks([...items, user('fix', { by: 'check' })], [], true)).toEqual(['done', 'done', 'of 2'])
    expect(marks([...items, user('and now')], [], true)).toBeNull()
    expect(marks([...items, user('and now')], [waits(2)], true)).toEqual(['done', 'done', 'of 3'])
    // A word during the last one is about that.
    expect(marks([...items, user('psst', { during: true })], [], true)).toEqual(['done', 'done', 'of 2'])
    expect(marks([...items, user('and now')], [waits(0, 'm'), waits(1, 'm')], true)).toEqual(['of 2'])
  })
})
