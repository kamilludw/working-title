import { isolateHistory } from '@codemirror/commands'
import { type EditorState, type Extension, StateEffect, StateField, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'

/** Whole lines that an agent is to change, or has changed. */
export interface Here {
  readonly from: number
  readonly to: number
  /** What was there. Null while that is still there. */
  readonly before: string | null
}
const setHere = StateEffect.define<Here | null>()

/** So much of the file on either side goes along. */
const AROUND = 12_000

class Before extends WidgetType {
  readonly text: string
  constructor(text: string) {
    super()
    this.text = text
  }
  override eq(other: Before) {
    return other.text === this.text
  }
  toDOM() {
    const dom = document.createElement('pre')
    dom.className = 'cm-hereBefore'
    dom.setAttribute('aria-label', 'Before this change')
    dom.textContent = this.text
    return dom
  }
}

const hereField = StateField.define<Here | null>({
  create: () => null,
  update: (here, { changes, effects, newDoc }) => {
    const news = effects.findLast((effect) => effect.is(setHere))
    if (news) return news.value
    if (here === null || changes.empty) return here
    const [from, to] = [changes.mapPos(here.from, -1), changes.mapPos(here.to, 1)]
    // The change may have been undone in the text itself.
    return { from, to, before: here.before === newDoc.sliceString(from, to) ? null : here.before }
  },
  provide: (field) =>
    EditorView.decorations.compute([field, 'doc'], (state) => {
      const here = state.field(field)
      if (here === null) return Decoration.none
      const { before, from, to } = here
      const marks = [
        ...(before ? [Decoration.widget({ widget: new Before(before), block: true, side: -1 }).range(from)] : []),
      ]
      const line = Decoration.line({ class: before === null ? 'cm-here' : 'cm-hereNew' })
      for (let at = state.doc.lineAt(from); ; at = state.doc.line(at.number + 1)) {
        marks.push(line.range(at.from))
        if (at.to >= to || at.number === state.doc.lines) break
      }
      return Decoration.set(marks)
    }),
})

const theme = EditorView.baseTheme({
  '.cm-here': { backgroundColor: 'color-mix(in srgb, var(--accent) 10%, transparent)' },
  '.cm-hereNew': { backgroundColor: 'color-mix(in srgb, var(--good) 12%, transparent)' },
  '.cm-hereBefore': {
    margin: '0',
    padding: '0 2px 0 6px',
    maxHeight: '20em',
    overflow: 'auto',
    font: 'inherit',
    backgroundColor: 'color-mix(in srgb, var(--bad) 9%, var(--bg))',
  },
})

/** Lets lines be changed by an agent. `onChange` hears which, and what became of them. */
export const editHere = (onChange: (here: Here | null) => void): Extension => [
  hereField,
  theme,
  EditorView.updateListener.of(({ startState, state }) => {
    const here = state.field(hereField)
    if (here !== startState.field(hereField, false)) onChange(here)
  }),
]

const hereIn = (state: EditorState) => state.field(hereField, false) ?? null

/** The lines of the selection, or that of the cursor. */
export const begin = ({ doc, selection }: EditorState): TransactionSpec => {
  const { empty, from, to } = selection.main
  const last = doc.lineAt(to)
  // A selection of whole lines ends at the start of the next one.
  const end = !empty && to === last.from ? to - 1 : last.to
  return { effects: setHere.of({ from: doc.lineAt(from).from, to: end, before: null }) }
}
export const end: TransactionSpec = { effects: setHere.of(null) }

/** What the agent has to know. */
export const materialIn = (state: EditorState) => {
  const here = hereIn(state)
  if (here === null) return null
  const { from, to } = here
  return {
    before: state.sliceDoc(Math.max(0, from - AROUND), from),
    lines: state.sliceDoc(from, to),
    after: state.sliceDoc(to, to + AROUND),
  }
}

const replace = ({ from, to }: Here, insert: string, here: Here | null): TransactionSpec => ({
  changes: { from, to, insert },
  // What was selected would hide the colour of the new lines.
  selection: { anchor: from },
  scrollIntoView: true,
  effects: setHere.of(here),
  annotations: isolateHistory.of('full'),
})

/** Puts the agent's lines there. Null when what it was asked about, `asked`, has changed since. */
export const change = (state: EditorState, asked: string, lines: string): TransactionSpec | null => {
  const here = hereIn(state)
  if (here === null || state.sliceDoc(here.from, here.to) !== asked) return null
  const insert = state.toText(lines).toString()
  return replace(here, insert, { from: here.from, to: here.from + insert.length, before: here.before ?? asked })
}
export const undo = (state: EditorState): TransactionSpec | null => {
  const here = hereIn(state)
  return here && here.before !== null ? replace(here, here.before, null) : null
}
