import { type EditorState, StateField, Transaction } from '@codemirror/state'
import type { Change } from '../../shared/edits.ts'

interface Part {
  readonly from: number
  readonly to: number
}

/** Parts that touch become one. */
const joined = (parts: ReadonlyArray<Part>): ReadonlyArray<Part> => {
  const all: Array<Part> = []
  for (const part of parts.filter(({ from, to }) => from < to).sort((a, b) => a.from - b.from)) {
    const last = all.at(-1)
    if (last && part.from <= last.to) all[all.length - 1] = { from: last.from, to: Math.max(last.to, part.to) }
    else all.push(part)
  }
  return all
}

/** What ⌘Z can take out of the text, first to last. */
export const undoableParts = StateField.define<ReadonlyArray<Part>>({
  create: () => [],
  update: (parts, transaction) => {
    const { changes } = transaction
    if (changes.empty) return parts
    const all = parts.map(({ from, to }) => ({ from: changes.mapPos(from, 1), to: changes.mapPos(to, -1) }))
    if (transaction.annotation(Transaction.addToHistory) !== false)
      changes.iterChangedRanges((_, __, from, to) => all.push({ from, to }))
    return joined(all)
  },
})

/**
 * Changes of whole lines, each beside what ⌘Z can take out and not in the middle of it. After ↵ and a new line, that is
 * the line break before it and the line. Somebody else's line above it has to go before that line break: `\nnew` at the
 * end of the line before is the same as `new\n` at the start of this one.
 */
export const besideUndoable = (state: EditorState, changes: ReadonlyArray<Change>): ReadonlyArray<Change> => {
  const { doc } = state
  const parts = state.field(undoableParts)
  const isStart = (at: number) => doc.lineAt(at).from === at
  const isEnd = (at: number) => doc.lineAt(at).to === at
  /**
   * Whether what was typed up to `at` or beyond begins with a line break. From within or the end of a line, it always
   * does. From the start of one, only if it also stops at the end of one: else it is whole lines, or stands before what
   * was there. If it stops at `at`, it is whole lines too, and for lines that go it is the line break after them.
   */
  const isAfterBreak = (at: number, isRemoval: boolean) => {
    const part = parts.find(({ from, to }) => from < at && at <= to)
    if (part === undefined) return false
    if (at === part.to) return !isRemoval && !isStart(part.from)
    return !isStart(part.from) || (isEnd(part.to) && doc.sliceString(part.from, part.from + 1) === '\n')
  }
  return changes.map((change) => {
    const { from, insert, to } = change
    if (!isStart(from) || !isStart(to) || !/^$|\n$/.test(insert)) return change
    const line = insert.slice(0, -1)
    // The last line break stays, whoever wrote it.
    if (from < to && insert) return { from, to: to - 1, insert: line }
    return from > 0 && isAfterBreak(to, !insert)
      ? { from: from - 1, to: to - 1, insert: insert && `\n${line}` }
      : change
  })
}
