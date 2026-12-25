import { isolateHistory } from '@codemirror/commands'
import { type EditorState, type Extension, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import { findConflicts, type MarkedConflict, type Taken, taking } from '../shared/conflictMarks.ts'
import type { Stopped } from '../shared/rpc/git.ts'

export type Sides = Pick<Stopped, 'current' | 'incoming'>

const replacing = (text: string, conflict: MarkedConflict, taken: Taken) => ({
  from: conflict.from,
  to: conflict.to,
  insert: taking(text, conflict, taken),
})
/** Each is one step to undo. */
const step = { annotations: isolateHistory.of('full'), userEvent: 'input.take' }

const button = (label: string, run: () => void) => {
  const it = document.createElement('button')
  it.type = 'button'
  it.textContent = label
  it.addEventListener('click', run)
  return it
}

/** In place of a mark: whose lines come next, and what takes them. */
class Heading extends WidgetType {
  readonly name: string
  readonly action: string | null
  readonly taken: Taken | null
  constructor(name: string, action: string | null, taken: Taken | null) {
    super()
    this.name = name
    this.action = action
    this.taken = taken
  }
  override eq(other: Heading) {
    return other.name === this.name && other.action === this.action && other.taken === this.taken
  }
  override toDOM(view: EditorView) {
    const line = document.createElement('div')
    line.className = `cm-side cm-side-${this.taken ?? 'base'}`
    if (this.name !== '') {
      const name = document.createElement('span')
      name.textContent = this.name
      name.title = this.name
      line.append(name)
    }
    const { action, taken } = this
    if (action !== null && taken !== null)
      line.append(
        button(action, () => {
          const text = view.state.doc.toString()
          const at = view.posAtDOM(line)
          const conflict = findConflicts(text).conflicts.find(({ from, to }) => from <= at && at < to)
          if (conflict) view.dispatch({ changes: replacing(text, conflict, taken), ...step })
          view.focus()
        }),
      )
    return line
  }
  override ignoreEvent() {
    return true
  }
}

/** What each side has behind its name. */
export const SIDE_COLORS = {
  current: 'color-mix(in srgb, var(--good) 24%, var(--bg))',
  incoming: 'color-mix(in srgb, var(--accent) 24%, var(--bg))',
}

const sideLine = {
  current: Decoration.line({ class: 'cm-line-current' }),
  base: Decoration.line({ class: 'cm-line-base' }),
  incoming: Decoration.line({ class: 'cm-line-incoming' }),
}

const look = EditorView.theme({
  '.cm-side': {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    minHeight: '24px',
    padding: '1px 8px 1px 6px',
    font: '12px system-ui, sans-serif',
  },
  '.cm-side > span': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: '600' },
  '.cm-side > button': {
    flexShrink: '0',
    border: '1px solid var(--line)',
    borderRadius: '4px',
    padding: '0 6px',
    background: 'var(--bg)',
    color: 'var(--text)',
  },
  '.cm-side > button:hover': { background: 'var(--panel)' },
  '.cm-side-current': { background: SIDE_COLORS.current },
  '.cm-side-incoming': { background: SIDE_COLORS.incoming },
  '.cm-side-base': { background: 'var(--panel)', color: 'var(--muted)' },
  '.cm-side-both': { background: 'var(--panel)' },
  '.cm-line-current, .cm-line-current.cm-activeLine': {
    background: 'color-mix(in srgb, var(--good) 11%, transparent)',
  },
  '.cm-line-incoming, .cm-line-incoming.cm-activeLine': {
    background: 'color-mix(in srgb, var(--accent) 11%, transparent)',
  },
  '.cm-line-base': { background: 'var(--panel)', color: 'var(--muted)' },
})

const decorate = ({ doc }: EditorState, sides: Sides): DecorationSet => {
  const heading = (name: string, action: string | null, taken: Taken | null, at: { from: number; to: number }) =>
    Decoration.replace({ widget: new Heading(name, action, taken), block: true }).range(at.from, at.to)
  const lines = (side: keyof typeof sideLine, { from, to }: { from: number; to: number }) => {
    const found = []
    for (let at = from; at < to; at = doc.lineAt(at).to + 1) found.push(sideLine[side].range(at))
    return found
  }
  return Decoration.set(
    findConflicts(doc.toString()).conflicts.flatMap(({ current, incoming, marks }) => [
      heading(sides.current, 'Take', 'current', marks.current),
      ...lines('current', current),
      ...(marks.base
        ? [
            heading('Before', null, null, marks.base),
            ...lines('base', { from: marks.base.to + 1, to: marks.incoming.from }),
          ]
        : []),
      heading(sides.incoming, 'Take', 'incoming', marks.incoming),
      ...lines('incoming', incoming),
      heading('', 'Take both', 'both', marks.end),
    ]),
    true,
  )
}

/** Shows the conflicts in an editor with the names of their sides, and buttons to take one. */
export const conflictMarks = (sides: Sides): Extension => {
  const field = StateField.define<DecorationSet>({
    create: (state) => decorate(state, sides),
    update: (now, { docChanged, state }) => (docChanged ? decorate(state, sides) : now),
    provide: (it) => [
      EditorView.decorations.from(it),
      // The cursor never stops at a line that isn't there to be seen.
      EditorView.atomicRanges.of((view) =>
        view.state.field(it).update({ filter: (_from, _to, { spec }) => spec.widget !== undefined }),
      ),
    ],
  })
  return [field, look]
}

export const takeAll = (view: EditorView, taken: Taken) => {
  const text = view.state.doc.toString()
  view.dispatch({ changes: findConflicts(text).conflicts.map((conflict) => replacing(text, conflict, taken)), ...step })
}

/** Goes to the first conflict after the cursor, or after the last one to the first. */
export const goToNext = (view: EditorView) => {
  const { conflicts } = findConflicts(view.state.doc.toString())
  const next = conflicts.find(({ current }) => current.from > view.state.selection.main.head) ?? conflicts[0]
  if (!next) return
  view.dispatch({
    selection: { anchor: next.current.from },
    effects: EditorView.scrollIntoView(next.from, { y: 'start', yMargin: 48 }),
  })
}
