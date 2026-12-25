import { isolateHistory } from '@codemirror/commands'
import { Chunk } from '@codemirror/merge'
import {
  type EditorState,
  type Extension,
  Prec,
  StateEffect,
  StateField,
  type Text,
  type TransactionSpec,
} from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  keymap,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view'
import { byLine } from '../../shared/lineDiff.ts'
import { withKeys } from '../commands.ts'
import { drawIcon, type IconName } from '../Icon.tsx'

/** Typing has to stay smooth, also in a file that has little in common with the commit. */
const EFFORT = byLine({ scanLimit: 500, timeout: 100 })

interface Marks {
  /** Null when the last commit doesn't have the file. */
  readonly committed: Text | null
  /** Each is about whole lines, first to last. */
  readonly chunks: ReadonlyArray<Chunk>
  /** Where the change is whose old lines are shown. */
  readonly shown: number | null
}
const setCommitted = StateEffect.define<Text | null>()
/** Shows the old lines of the change at a position. */
export const setShown = StateEffect.define<number | null>()

/** Of blank lines at the start of a file, the comparison can leave a change of nothing. */
const real = (chunks: ReadonlyArray<Chunk>) => chunks.filter(({ fromA, fromB, toA, toB }) => fromA < toA || fromB < toB)
const chunkAt = (chunks: ReadonlyArray<Chunk>, at: number) =>
  chunks.find(({ endB, fromB }) => fromB <= at && at <= endB) ?? null

export const kindOf = ({ fromA, fromB, toA, toB }: Chunk) =>
  fromA === toA ? 'added' : fromB === toB ? 'removed' : 'changed'

const marksField = StateField.define<Marks>({
  create: () => ({ committed: null, chunks: [], shown: null }),
  update: (before, { changes, docChanged, effects, newDoc }) => {
    let { chunks, committed, shown } = before
    const news = effects.findLast((effect) => effect.is(setCommitted))
    if (news) {
      committed = news.value
      chunks = committed ? real(Chunk.build(committed, newDoc, EFFORT)) : []
    } else if (docChanged && committed) chunks = real(Chunk.updateB(chunks, committed, newDoc, changes, EFFORT))
    if (shown !== null) shown = changes.mapPos(shown)
    for (const effect of effects) if (effect.is(setShown)) shown = effect.value
    if (shown !== null) shown = chunkAt(chunks, shown)?.fromB ?? null
    if (committed === before.committed && chunks === before.chunks && shown === before.shown) return before
    return { committed, chunks, shown }
  },
  provide: (field) => EditorView.decorations.compute([field], (state) => oldLines(state.field(field))),
})

/** What is different from the last commit, first to last. */
export const changesIn = (state: EditorState) => state.field(marksField).chunks
/** Compares with that text from now on. */
export const withCommitted = (committed: Text | null) => ({ effects: setCommitted.of(committed) })

const oldTextOf = (committed: Text, { endA, fromA }: Chunk) => committed.sliceString(fromA, endA)

const lineOfCursor = ({ state }: EditorView) => state.doc.lineAt(state.selection.main.head).from

/** Goes to the next change, or the previous one, and around at the end. */
export const stepChange = (view: EditorView, direction: 1 | -1) => {
  const { chunks, shown } = view.state.field(marksField)
  const from = shown ?? lineOfCursor(view)
  const next =
    direction === 1
      ? (chunks.find(({ fromB }) => fromB > from) ?? chunks[0])
      : (chunks.findLast(({ endB }) => endB < from) ?? chunks.at(-1))
  if (!next) return
  view.dispatch({
    selection: { anchor: next.fromB },
    effects: [
      EditorView.scrollIntoView(next.fromB, { y: 'center' }),
      ...(shown === null ? [] : [setShown.of(next.fromB)]),
    ],
  })
  view.focus()
}
const hide = (view: EditorView) => {
  if (view.state.field(marksField).shown === null) return false
  view.dispatch({ effects: setShown.of(null) })
  view.focus()
  return true
}
/** Shows what was there before, or no longer. */
const toggleAt = (view: EditorView, line: number) => {
  const { chunks, shown } = view.state.field(marksField)
  const chunk = chunkAt(chunks, line)
  if (!chunk) return false
  view.dispatch({ effects: setShown.of(shown === chunk.fromB ? null : chunk.fromB) })
  return true
}
export const toggleChange = (view: EditorView) => toggleAt(view, lineOfCursor(view))

/** Makes the shown change undone, which can be undone itself. */
export const putBack = (state: EditorState): TransactionSpec | null => {
  const { chunks, committed, shown } = state.field(marksField)
  const { doc } = state
  const chunk = shown === null ? null : chunkAt(chunks, shown)
  if (!committed || !chunk) return null
  const { fromA, fromB, toA, toB } = chunk
  return {
    changes: {
      from: fromB,
      to: Math.min(doc.length, toB),
      insert: oldTextOf(committed, chunk) + (fromA !== toA && toB <= doc.length ? '\n' : ''),
    },
    selection: { anchor: fromB },
    annotations: isolateHistory.of('full'),
    userEvent: 'revert',
  }
}

/** What was there, above what is there now. */
class OldLines extends WidgetType {
  /** Null when nothing was. */
  readonly text: string | null
  constructor(text: string | null) {
    super()
    this.text = text
  }
  override eq(other: OldLines) {
    return other.text === this.text
  }
  toDOM(view: EditorView) {
    const dom = document.createElement('section')
    dom.className = 'cm-old'
    dom.setAttribute('aria-label', 'Before this change')
    // The editor hears nothing from in here.
    dom.onkeydown = ({ key }) => key === 'Escape' && hide(view)
    const bar = dom.appendChild(document.createElement('div'))
    const button = (label: string, icon: IconName | null, title: string, run: () => unknown) => {
      const made = bar.appendChild(document.createElement('button'))
      made.type = 'button'
      made.title = title
      made.ariaLabel = label
      made.append(icon === null ? label : drawIcon(icon))
      made.onclick = run
    }
    button('Put back', null, this.text === null ? 'Remove these lines' : 'Put the old lines back', () => {
      const spec = putBack(view.state)
      if (spec) view.dispatch(spec)
      view.focus()
    })
    button('Previous change', 'arrowUp', withKeys('Previous change', 'previous-change'), () => stepChange(view, -1))
    button('Next change', 'arrowDown', withKeys('Next change', 'next-change'), () => stepChange(view, 1))
    button('Close', 'close', 'Close', () => hide(view))
    if (this.text !== null) dom.appendChild(document.createElement('pre')).textContent = this.text
    return dom
  }
  override ignoreEvent() {
    return true
  }
}
const oldLines = ({ chunks, committed, shown }: Marks): DecorationSet => {
  const chunk = shown === null ? null : chunkAt(chunks, shown)
  if (!committed || !chunk) return Decoration.none
  const widget = new OldLines(kindOf(chunk) === 'added' ? null : oldTextOf(committed, chunk))
  return Decoration.set(Decoration.widget({ widget, block: true, side: -1 }).range(chunk.fromB))
}

class Marker extends GutterMarker {
  override readonly elementClass: string
  constructor(kind: ReturnType<typeof kindOf>) {
    super()
    this.elementClass = `cm-change cm-change-${kind}`
  }
}
const MARKERS = { added: new Marker('added'), changed: new Marker('changed'), removed: new Marker('removed') }

const look = EditorView.theme({
  '.cm-changes .cm-gutterElement': { width: '9px', boxSizing: 'border-box', borderLeft: '3px solid transparent' },
  '.cm-changes .cm-change': { cursor: 'pointer' },
  '.cm-changes .cm-change-added': { borderLeftColor: 'color-mix(in srgb, var(--good) 65%, transparent)' },
  '.cm-changes .cm-change-changed': { borderLeftColor: 'color-mix(in srgb, var(--accent) 65%, transparent)' },
  '.cm-changes .cm-change-added:hover': { borderLeftColor: 'var(--good)' },
  '.cm-changes .cm-change-changed:hover': { borderLeftColor: 'var(--accent)' },
  // Between two lines, as there is none of its own.
  '.cm-changes .cm-change-removed': { position: 'relative' },
  '.cm-changes .cm-change-removed::before': {
    content: '""',
    position: 'absolute',
    left: '-3px',
    top: '-4px',
    border: '4px solid transparent',
    borderLeft: '6px solid color-mix(in srgb, var(--bad) 75%, transparent)',
  },
  '.cm-old': {
    borderTop: '1px solid var(--line)',
    borderBottom: '1px solid var(--line)',
    backgroundColor: 'color-mix(in srgb, var(--bad) 9%, var(--bg))',
  },
  '.cm-old > div': {
    position: 'sticky',
    left: '0',
    display: 'flex',
    alignItems: 'center',
    gap: '2px',
    width: 'max-content',
    padding: '2px 0 0 2px',
    font: '12px system-ui, sans-serif',
  },
  '.cm-old button': { padding: '3px 4px', borderRadius: '4px', color: 'var(--muted)', cursor: 'default' },
  '.cm-old button:hover': { color: 'var(--text)' },
  '.cm-old button:first-child': { color: 'var(--accent)' },
  '.cm-old svg': { width: '14px', height: '14px' },
  '.cm-old pre': { margin: '0', padding: '0 2px 2px 6px', maxHeight: '20em', overflow: 'auto', font: 'inherit' },
})

/** Marks what is different from the last commit, once `withCommitted` said what that has. */
export const changeMarks: Extension = [
  marksField,
  gutter({
    class: 'cm-changes',
    lineMarker: (view, { from }) => {
      const chunk = chunkAt(view.state.field(marksField).chunks, from)
      return chunk && MARKERS[kindOf(chunk)]
    },
    lineMarkerChange: ({ startState, state }: ViewUpdate) =>
      startState.field(marksField).chunks !== state.field(marksField).chunks,
    domEventHandlers: {
      mousedown: (view, { from }, event) => (event as MouseEvent).button === 0 && toggleAt(view, from),
    },
  }),
  Prec.high(keymap.of([{ key: 'Escape', run: hide }])),
  look,
]
