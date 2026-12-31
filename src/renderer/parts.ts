import { getChunks, getOriginalDoc } from '@codemirror/merge'
import type { EditorState, Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { Lines, Part } from '../shared/rpc/parts.ts'

/** What a diff shows: a file that changed, or all of one that came or went. */
export type Shown = 'both' | 'added' | 'removed'

/** How many lines are before a position, which is where a line starts or the end of the text. */
const linesBefore = (doc: Text, at: number) => (at > doc.length ? doc.lines : doc.lineAt(at).number - 1)

const NONE: Lines = { from: 0, to: 0 }
/** Each change of the diff, first to last. */
export const partsOf = (state: EditorState, shown: Shown): ReadonlyArray<Part> => {
  const { doc } = state
  const all = { from: 0, to: doc.lines }
  if (shown !== 'both') return [shown === 'added' ? { before: NONE, after: all } : { before: all, after: NONE }]
  const before = getOriginalDoc(state)
  const parts = (getChunks(state)?.chunks ?? []).map(
    ({ fromA, fromB, toA, toB }): Part => ({
      before: { from: linesBefore(before, fromA), to: linesBefore(before, toA) },
      after: { from: linesBefore(doc, fromB), to: linesBefore(doc, toB) },
    }),
  )
  // Of blank lines at the start of a file, the comparison can leave some out. As many lines as there are between two
  // changes on one side have to be there on the other.
  return parts.map(({ after, before: old }, index) => {
    const next = parts[index + 1] ?? { before: { from: before.lines }, after: { from: doc.lines } }
    const same = Math.min(next.before.from - old.to, next.after.from - after.to)
    return {
      before: { from: old.from, to: next.before.from - same },
      after: { from: after.from, to: next.after.from - same },
    }
  })
}

const size = ({ from, to }: Lines) => to - from
const overlap = (a: Lines, b: Lines): Lines => ({ from: Math.max(a.from, b.from), to: Math.min(a.to, b.to) })

/**
 * What the `chosen` lines, of those that are shown, are of a change. Null when that is nothing. Of as many lines before
 * and after, each stands for the one at its place. Otherwise staging a new line also takes the old ones away, and
 * `back` only brings them back together with all new ones.
 */
export const chosenOf = (part: Part, chosen: Lines, shown: Shown, back: boolean, count: number): Part | null => {
  if (shown === 'removed') {
    const before = overlap(part.before, chosen)
    return size(before) > 0 ? { before, after: NONE } : null
  }
  const { after, before } = part
  if (size(after) === 0) {
    // Lines that are gone are between two others.
    const isAfter = after.from === 0 ? chosen.from === 0 : chosen.from < after.from && after.from <= chosen.to
    return isAfter && (chosen.to > after.from || chosen.to === count) ? part : null
  }
  const lines = overlap(after, chosen)
  if (size(lines) <= 0) return null
  if (size(lines) === size(after)) return part
  if (size(before) === size(after)) {
    const shift = before.from - after.from
    return { before: { from: lines.from + shift, to: lines.to + shift }, after: lines }
  }
  return { before: back ? { from: before.from, to: before.from } : before, after: lines }
}

/** The old lines of a change. */
export const removedIn = (state: EditorState, change: number) => {
  const chunk = getChunks(state)?.chunks[change]
  if (!chunk || chunk.fromA === chunk.toA) return null
  const before = getOriginalDoc(state)
  return { line: before.lineAt(chunk.fromA).number, quote: before.sliceString(chunk.fromA, chunk.endA) }
}
/** The lines of the old text that are drawn in a block of removed ones, with their numbers from 1. */
export const linesInBlock = (view: EditorView, block: HTMLElement) => {
  const at = view.posAtDOM(block)
  const chunk = getChunks(view.state)?.chunks.find(({ fromB }) => fromB === at)
  if (!chunk || chunk.fromA >= chunk.toA) return []
  const before = getOriginalDoc(view.state)
  const last = before.lineAt(chunk.endA).number
  const lines = [...block.querySelectorAll('.cm-deletedLine')]
  // Of very many, those in the middle are folded.
  const fold = block.querySelector('.cm-collapsedLines')
  const above = fold
    ? lines.filter((line) => line.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).length
    : lines.length
  let start = chunk.fromA
  return lines.map((element, index) => {
    // Not by counting: the library can cut a line in two where the fold was, and leaves out a character there.
    const number = before.lineAt(Math.min(start, chunk.endA)).number
    start += (element.textContent?.length ?? 0) + 1
    return { element, number: index < above ? number : last + 1 - (lines.length - index) }
  })
}
const MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift']
/** Gives the removed line that was clicked last, null once the user went on from there. The cursor can't be in one. */
export const watchRemoved = (view: EditorView) => {
  let clicked: Element | null = null
  view.contentDOM.addEventListener('mousedown', ({ target }) => {
    clicked = target instanceof Element ? target.closest('.cm-deletedLine') : null
  })
  view.contentDOM.addEventListener('keydown', ({ key }) => {
    if (!MODIFIERS.includes(key)) clicked = null
  })
  return () => {
    const block = clicked?.closest<HTMLElement>('.cm-deletedChunk')
    if (!block || !view.contentDOM.contains(block)) return null
    const line = linesInBlock(view, block).find(({ element }) => element === clicked)?.number
    return line === undefined ? null : { line, quote: getOriginalDoc(view.state).line(line).text }
  }
}
/** Where there is room for something about a line of the old text: below the old lines of its change, or below itself. */
export const roomAt = (state: EditorState, oldLine: number) => {
  const { chunks } = getChunks(state) ?? { chunks: [] }
  const { from } = getOriginalDoc(state).line(oldLine)
  const change = chunks.find(({ fromA, toA }) => fromA <= from && from < toA)
  // Those lines are a widget at -1.
  if (change) return { at: Math.min(change.fromB, state.doc.length), side: -0.5 }
  const last = chunks.findLast(({ toA }) => toA <= from)
  return { at: state.doc.lineAt(from + (last ? last.toB - last.toA : 0)).to, side: 1 }
}
