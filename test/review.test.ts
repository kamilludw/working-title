import { describe, expect, it } from 'vitest'
import { addToDraft, findQuote, type ReviewComment, toMessage } from '../src/renderer/review.ts'

const comment = (value: Partial<ReviewComment>): ReviewComment => ({
  id: 'x',
  path: 'src/a.ts',
  line: 1,
  quote: 'a',
  text: 'Why?',
  ...value,
})

describe('review comments', () => {
  it('become a compact list, in the order of the files, without empty ones', () => {
    const comments = [
      comment({ path: 'src/b.ts', line: 3, quote: 'one\ntwo', text: ' First\nSecond\n' }),
      comment({ line: 10 }),
      comment({ line: 9, quote: '  const x = 1' }),
      comment({ line: 1, text: ' ' }),
    ]
    expect(toMessage(comments, '')).toBe(`Review comments:
- src/a.ts:9
  >   const x = 1
  Why?
- src/a.ts:10
  > a
  Why?
- src/b.ts:3-4
  > one
  > two
  First
  Second`)
  })
  it('cut long quotes, but keep the range', () => {
    const message = toMessage([comment({ quote: '1\n2\n3\n4\n5\n6\n7' })], '')
    expect(message).toContain('src/a.ts:1-7\n')
    expect(message).toContain('  > 5\n  > …\n  Why?')
  })
  it('say which commit they are about', () => {
    expect(toMessage([comment({ commit: 'abcdef1234' })], '')).toContain('- src/a.ts:1 (in abcdef1)\n')
  })
  it('say when their lines are gone', () => {
    expect(toMessage([comment({ removed: true, line: 4 })], '')).toContain('- src/a.ts:4 (removed)\n')
    expect(toMessage([comment({ removed: true, commit: 'abcdef1234' })], '')).toContain(':1 (removed) (in abcdef1)\n')
  })
  it('say when their lines have changed since', () => {
    expect(toMessage([comment({ changed: true, line: 31 })], '')).toContain(
      '- src/a.ts (was line 31, changed since)\n  > a\n',
    )
    expect(toMessage([comment({ changed: true, line: 4, quote: 'a\nb' })], '')).toContain(
      '(was lines 4-5, changed since)',
    )
    expect(toMessage([comment({ changed: false, line: 4 })], '')).toContain('- src/a.ts:4\n')
  })
  it('have paths from the folder the agent works in', () => {
    const pathFrom = (prefix: string, path: string) => /- (.*):1/.exec(toMessage([comment({ path })], prefix))?.[1]
    expect(pathFrom('apps/shop/', 'apps/shop/src/a.ts')).toBe('src/a.ts')
    expect(pathFrom('apps/shop/', 'apps/other/a.ts')).toBe('../other/a.ts')
    expect(pathFrom('apps/shop/', 'README.md')).toBe('../../README.md')
  })
  it('follow their lines when those move', () => {
    const lines = ['x', 'a', 'b', 'x', 'a']
    expect(findQuote(lines, { line: 1, quote: 'a\nb' })).toBe(2)
    expect(findQuote(lines, { line: 5, quote: 'x' })).toBe(4)
    expect(findQuote(lines, { line: 1, quote: 'x' })).toBe(1)
    expect(findQuote(lines, { line: 1, quote: 'gone' })).toBeNull()
  })
  it('go after what is in the message box already', () => {
    expect(addToDraft(' \n', 'x')).toBe('x\n\n')
    expect(addToDraft('Do this\n', 'x\n')).toBe('Do this\n\nx\n\n')
    expect(addToDraft(addToDraft('', 'x'), 'y')).toBe('x\n\ny\n\n')
  })
})
