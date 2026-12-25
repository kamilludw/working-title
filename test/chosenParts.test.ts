import { unifiedMergeView } from '@codemirror/merge'
import { EditorState, Text } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { take } from '../src/backend/git/parts.ts'
import { byLine } from '../src/renderer/files/lineDiff.ts'
import { chosenOf, partsOf, removedIn, roomAt } from '../src/renderer/parts.ts'
import type { Part } from '../src/shared/rpc/parts.ts'

const stateOf = (before: string, after: string) =>
  EditorState.create({
    doc: Text.of(after.split('\n')),
    extensions: unifiedMergeView({
      original: Text.of(before.split('\n')),
      diffConfig: byLine({ scanLimit: 1_000, timeout: 60_000 }),
    }),
  })
const stage = (before: string, after: string, parts: ReadonlyArray<Part>) =>
  take(
    before,
    after,
    parts.map((part) => ({ out: part.before, in: part.after })),
  )
const back = (before: string, after: string, parts: ReadonlyArray<Part>) =>
  take(
    after,
    before,
    parts.map((part) => ({ out: part.after, in: part.before })),
  )

describe('the parts of a diff', () => {
  it('make one text of the other, whatever is at the ends', () => {
    // Always the same ones.
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const textOf = () => Array.from({ length: random(7) }, () => ['a', 'b', '', 'c c'][random(4)]).join('\n')
    for (let round = 0; round < 3_000; round++) {
      const [before, after] = [textOf(), textOf()]
      const parts = partsOf(stateOf(before, after), 'both')
      const about = JSON.stringify([before, after, parts])
      assert.strictEqual(stage(before, after, parts), after, about)
      assert.strictEqual(back(before, after, parts), before, about)
      // One at a time is the same in the end.
      if (parts.length < 2) continue
      const half = stage(before, after, parts.slice(0, 1)) ?? ''
      assert.strictEqual(stage(half, after, partsOf(stateOf(half, after), 'both')), after, about)
    }
  })

  const before = '1\n2\n3\n4\n5\n'
  const choose = (after: string, from: number, to: number, how: 'stage' | 'back') => {
    const state = stateOf(before, after)
    const parts = partsOf(state, 'both').flatMap(
      (part) => chosenOf(part, { from, to }, 'both', how === 'back', state.doc.lines) ?? [],
    )
    return (how === 'stage' ? stage : back)(before, after, parts)
  }
  it('are what is selected of them', () => {
    // Line by line when there are as many.
    assert.strictEqual(choose('1\nB\nC\n4\n5\n', 2, 3, 'stage'), '1\n2\nC\n4\n5\n')
    assert.strictEqual(choose('1\nB\nC\n4\n5\n', 2, 3, 'back'), '1\nB\n3\n4\n5\n')
    assert.strictEqual(choose('1\nB\nC\nD\n3\n4\n5\n', 2, 3, 'stage'), '1\nC\n3\n4\n5\n')
    assert.strictEqual(choose('1\nB\nC\nD\n3\n4\n5\n', 2, 3, 'back'), '1\nB\nD\n3\n4\n5\n')
    assert.strictEqual(choose('1\nB\nC\nD\n3\n4\n5\n', 0, 4, 'back'), before)
    // Lines that are gone, by both of their neighbours.
    assert.strictEqual(choose('1\n2\n5\n', 1, 3, 'stage'), '1\n2\n5\n')
    assert.strictEqual(choose('1\n2\n5\n', 1, 2, 'stage'), before)
    assert.strictEqual(choose('3\n4\n5\n', 0, 1, 'stage'), '3\n4\n5\n')
    assert.strictEqual(choose('1\n2\nnew\n3\n4\n5\n', 0, 2, 'stage'), before)
  })
  it('can be lines of a deleted file', () => {
    const [part] = partsOf(stateOf('', 'a\nb\n'), 'removed')
    assert.isDefined(part)
    if (!part) return
    const chosen = chosenOf(part, { from: 1, to: 2 }, 'removed', false, 3)
    assert.deepStrictEqual(chosen, { before: { from: 1, to: 2 }, after: { from: 0, to: 0 } })
  })
})

describe('the old lines of a change', () => {
  const state = stateOf('1\n2\n3\n4\n5\n6', '1\nB\n4\n5\nnew\n6')
  it('are known with where they were', () => {
    assert.deepStrictEqual(removedIn(state, 0), { line: 2, quote: '2\n3' })
    assert.isNull(removedIn(state, 1))
    assert.deepStrictEqual(removedIn(stateOf('1\n2\n3\n', '1\n'), 0), { line: 2, quote: '2\n3' })
  })
  it('have their room below them, and what stayed has it below itself', () => {
    const lineAt = (oldLine: number) => {
      const { at, side } = roomAt(state, oldLine)
      return `${side > 0 ? 'below' : 'above'} ${state.doc.lineAt(at).text}`
    }
    assert.deepStrictEqual([1, 2, 3, 4, 6].map(lineAt), ['below 1', 'above B', 'above B', 'below 4', 'below 6'])
  })
})
