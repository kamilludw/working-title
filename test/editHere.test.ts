import { EditorSelection, EditorState } from '@codemirror/state'
import { assert, describe, it } from 'vitest'
import { begin, change, editHere, end, type Here, materialIn, undo } from '../src/renderer/files/editHere.ts'

const start = (doc: string, from: number, to = from) =>
  EditorState.create({ doc, selection: EditorSelection.single(from, to), extensions: editHere((_: Here | null) => {}) })
const apply = (state: EditorState, spec: ReturnType<typeof change>) => {
  assert.isNotNull(spec)
  return spec === null ? state : state.update(spec).state
}

describe('changing lines where they are', () => {
  it('is about whole lines, without the one that a selection only touches', () => {
    const state = start('one\ntwo\nthree\nfour', 5, 8)
    assert.deepStrictEqual(materialIn(state.update(begin(state)).state), {
      ...{ before: 'one\n', lines: 'two', after: '\nthree\nfour' },
    })
    const empty = start('one\n\ntwo', 4)
    assert.strictEqual(materialIn(empty.update(begin(empty)).state)?.lines, '')
    assert.isNull(materialIn(empty))
  })
  it('replaces them, again and again, and brings back what was there first', () => {
    let state = start('one\ntwo\nthree', 4)
    state = state.update(begin(state)).state
    state = apply(state, change(state, 'two', 'zwei\nzwo'))
    assert.strictEqual(state.doc.toString(), 'one\nzwei\nzwo\nthree')
    state = apply(state, change(state, 'zwei\nzwo', 'deux'))
    state = state.update({ changes: { from: 0, insert: 'zero\n' } }).state
    state = apply(state, undo(state))
    assert.strictEqual(state.doc.toString(), 'zero\none\ntwo\nthree')
    assert.isNull(materialIn(state))
  })
  it('leaves alone what has changed meanwhile, or is no longer asked for', () => {
    let state = start('one\ntwo', 0)
    state = state.update(begin(state)).state
    assert.isNull(undo(state))
    const typed = state.update({ changes: { from: 1, insert: 'x' } }).state
    assert.isNull(change(typed, 'one', 'eins'))
    assert.isNull(change(state.update(end).state, 'one', 'eins'))
  })
})
