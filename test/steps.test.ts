import { unifiedMergeView } from '@codemirror/merge'
import { EditorState, Text } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { enterIn, type Step, stepIn } from '../src/renderer/steps.ts'

/** The lines that the key goes to, from line `start` on. */
const walk = (before: string | null, after: string, start: number, step: Step) => {
  const doc = Text.of(after.split('\n'))
  let state = EditorState.create({
    doc,
    selection: { anchor: doc.line(start).from },
    extensions: before === null ? [] : unifiedMergeView({ original: Text.of(before.split('\n')) }),
  })
  const lines: Array<number> = []
  for (let change = stepIn(state, step); change && lines.length < 9; change = stepIn(state, step)) {
    lines.push(doc.lineAt(change.from).number)
    state = state.update({ selection: { anchor: change.from } }).state
  }
  return lines
}

describe('going through the changes of a diff', () => {
  const before = '1\n2\n3\n4\n5\n6\n7\n8'
  const after = '1\nB\nB\n3\n4\nE\n6\n7\n8'
  it('ends at the last one, and at the first one on the way back', () => {
    expect(walk(before, after, 1, 1)).toEqual([2, 6])
    expect(walk(before, after, 6, 1)).toEqual([])
    expect(walk(before, after, 9, -1)).toEqual([6, 2])
    expect(walk(before, after, 2, -1)).toEqual([])
  })
  it('counts from the change that the cursor is in, or between two', () => {
    expect(walk(before, after, 3, 1)).toEqual([6])
    expect(walk(before, after, 3, -1)).toEqual([])
    expect(walk(before, after, 5, 1)).toEqual([6])
    expect(walk(before, after, 5, -1)).toEqual([2])
  })
  it('finds lines that are gone, also from the end', () => {
    expect(walk(before, '1\n3\n4\n5\n6', 1, 1)).toEqual([2, 5])
    expect(walk(before, '1\n3\n4\n5\n6', 5, -1)).toEqual([2])
  })
  it('takes a whole file as one', () => {
    expect(walk(null, after, 4, 1)).toEqual([])
    expect(walk(null, after, 4, -1)).toEqual([])
  })
  it('comes in at the near end', () => {
    const state = EditorState.create({
      doc: Text.of(after.split('\n')),
      extensions: unifiedMergeView({ original: Text.of(before.split('\n')) }),
    })
    expect(enterIn(state, 1)).toMatchObject({ from: 2, gone: 1 })
    expect(state.doc.lineAt(enterIn(state, -1)?.from ?? 0).number).toBe(6)
    expect(enterIn(EditorState.create({ doc: 'a' }), -1)).toMatchObject({ from: 0, gone: 0 })
  })
})
