import { getChunks, getOriginalDoc } from '@codemirror/merge'
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/** To the next change, or to the previous one. */
export type Step = 1 | -1

/** A change in a diff: from where to where it is, and how many lines are gone above it. */
interface Change {
  readonly from: number
  readonly to: number
  readonly gone: number
}
const changesIn = (state: EditorState): ReadonlyArray<Change> => {
  const chunks = getChunks(state)?.chunks
  // All of a file that came or went is one.
  if (!chunks) return [{ from: 0, to: Number.POSITIVE_INFINITY, gone: 0 }]
  const before = getOriginalDoc(state)
  return chunks.map(({ endA, fromA, fromB, toA, toB }) => ({
    // Lines that are gone from the end of the file are after it.
    from: Math.min(fromB, state.doc.length),
    to: toB,
    gone: fromA === toA ? 0 : before.lineAt(endA).number - before.lineAt(fromA).number + 1,
  }))
}

/** The change next to the one at the cursor. Null at the end. */
export const stepIn = (state: EditorState, step: Step) => {
  const { head } = state.selection.main
  const all = changesIn(state)
  return (
    (step === 1 ? all.find(({ from }) => from > head) : all.findLast(({ from, to }) => from < head && to <= head)) ??
    null
  )
}
/** The change where one comes in from another file. Null when only the ends of lines differ. */
export const enterIn = (state: EditorState, step: Step) => changesIn(state).at(step === 1 ? 0 : -1) ?? null

/** Longer ones would push the change itself out of sight. */
const MOST_ABOVE = 15
/** Puts the cursor at a change, with what is gone above it below the file's name. */
export const goToChange = (view: EditorView, { from, gone }: Change) => {
  const yMargin = 40 + Math.min(gone, MOST_ABOVE) * view.defaultLineHeight
  view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'start', yMargin }) })
  view.focus()
}
