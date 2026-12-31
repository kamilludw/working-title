import { getChunks, getOriginalDoc } from '@codemirror/merge'
import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view'
import type { Lines, MovedLines } from '../shared/rpc/parts.ts'

type Moved = Pick<MovedLines, 'added' | 'removed'>
const NONE: Moved = { added: [], removed: [] }

const has = (lines: ReadonlyArray<Lines>, line: number) => lines.some(({ from, to }) => from <= line && line < to)
const MOVED = Decoration.line({ class: 'moved' })

const setMoved = StateEffect.define<Moved>()
/** `isOld` is for a view of a file that is gone. */
const makeField = (isOld: boolean) =>
  StateField.define<{ readonly moved: Moved; readonly drawn: DecorationSet }>({
    create: () => ({ moved: NONE, drawn: Decoration.none }),
    update: (now, { changes, effects, state: { doc } }) =>
      effects.reduce(
        (now, effect) => {
          if (!effect.is(setMoved)) return now
          const { added, removed } = effect.value
          const lines = (isOld ? removed : added).flatMap(({ from, to }) =>
            Array.from({ length: Math.min(to, doc.lines) - from }, (_, at) =>
              MOVED.range(doc.line(from + at + 1).from),
            ),
          )
          return { moved: effect.value, drawn: Decoration.set(lines) }
        },
        changes.empty ? now : { ...now, drawn: now.drawn.map(changes) },
      ),
    provide: (field) => EditorView.decorations.from(field, ({ drawn }) => drawn),
  })

const theme = EditorView.theme({
  // As strong as the rules for what changed, which come before.
  '&.cm-merge-b .cm-changedLine.moved, &.only-added .cm-line.moved, &.only-removed .cm-line.moved': {
    backgroundColor: 'var(--panel)',
  },
  // Over the colour of all that is gone there, up to its edge.
  '.cm-deletedChunk .cm-deletedLine.moved': {
    backgroundColor: 'var(--panel)',
    marginLeft: '-6px',
    paddingLeft: '6px',
  },
  '&.cm-merge-b .moved .cm-changedText, & .cm-deletedChunk .moved .cm-deletedText': { background: 'none' },
})

/**
 * Greys the lines that only moved, among those that are shown as changed. The library draws the removed lines of a change
 * as one block, so those are marked once they are drawn.
 */
export const movedLines = (isOld: boolean) => {
  const field = makeField(isOld)
  /** What each block was marked for. */
  const marked = new WeakMap<HTMLElement, readonly [Moved, number]>()
  const mark = EditorView.updateListener.of(({ view }) => {
    const { moved } = view.state.field(field)
    for (const block of view.contentDOM.querySelectorAll<HTMLElement>('.cm-deletedChunk')) {
      const [last, count] = marked.get(block) ?? [NONE, 0]
      if (moved === last && (moved === NONE || count === block.childElementCount)) continue
      marked.set(block, [moved, block.childElementCount])
      const at = view.posAtDOM(block)
      const chunk = getChunks(view.state)?.chunks.find(({ fromB }) => fromB === at)
      if (!chunk || chunk.fromA >= chunk.toA) continue
      const before = getOriginalDoc(view.state)
      const [first, end] = [before.lineAt(chunk.fromA).number - 1, before.lineAt(chunk.endA).number]
      const lines = [...block.querySelectorAll('.cm-deletedLine')]
      // Of very many, those in the middle are folded.
      const fold = block.querySelector('.cm-collapsedLines')
      const above = fold ? lines.filter((line) => line.compareDocumentPosition(fold) & 4).length : lines.length
      lines.forEach((line, index) => {
        const number = index < above ? first + index : end - (lines.length - index)
        line.classList.toggle('moved', has(moved.removed, number))
      })
    }
  })
  return [field, theme, mark]
}
export const showMoved = (view: EditorView, moved: Moved | null) =>
  view.dispatch({ effects: setMoved.of(moved ?? NONE) })
