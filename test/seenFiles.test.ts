import { describe, expect, it } from 'vitest'
import { NOTHING_SEEN, stillSeen, withLooked, withVersions } from '../src/renderer/seenFiles.ts'

const none = new Set<string>()
describe('the files whose changes were seen', () => {
  it('are those that were opened or folded, as they were then', () => {
    const opened = withLooked(NOTHING_SEEN, none, new Set(['Unstaged a b.ts']))
    expect(opened).toEqual({ 'Unstaged a b.ts': null })
    const seen = withVersions(opened, { 'Unstaged a b.ts': '1', 'Unstaged c.ts': '1' })
    expect(seen).toEqual({ 'Unstaged a b.ts': '1' })
    expect(stillSeen(seen, { 'Unstaged a b.ts': '1' })).toEqual(new Set(['a b.ts']))
    // Changed while it is open: the user may not be there.
    expect(withVersions(seen, { 'Unstaged a b.ts': '2' })).toBe(seen)
    expect(stillSeen(seen, { 'Unstaged a b.ts': '2' })).toEqual(none)
    const folded = withVersions(withLooked(seen, new Set(['Unstaged a b.ts']), none), { 'Unstaged a b.ts': '2' })
    expect(stillSeen(folded, { 'Unstaged a b.ts': '2' })).toEqual(new Set(['a b.ts']))
  })
  it('are the same in another list, but not another file with the same change', () => {
    const seen = { 'Unstaged a.ts': '1' }
    expect(stillSeen(seen, { 'Staged a.ts': '1', 'Staged b.ts': '1' })).toEqual(new Set(['a.ts']))
  })
  it('leave out commits, and the oldest of very many', () => {
    expect(withLooked(NOTHING_SEEN, none, new Set([`${'a'.repeat(40)} a.ts`]))).toBe(NOTHING_SEEN)
    const many = withLooked(NOTHING_SEEN, none, new Set(Array.from({ length: 200 }, (_, n) => `Staged ${n}`)))
    const more = withLooked(many, none, new Set(['Staged new']))
    expect(Object.keys(more)).toHaveLength(200)
    expect(more).toHaveProperty(['Staged new'])
    expect(more).not.toHaveProperty(['Staged 0'])
  })
})
