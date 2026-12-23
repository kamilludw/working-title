import {
  Compartment,
  type EditorState,
  type Extension,
  type Range,
  RangeSet,
  StateField,
  type Text,
  type TransactionSpec,
} from '@codemirror/state'
import { EditorView, GutterMarker, gutter } from '@codemirror/view'
import type { Blame } from '../../shared/rpc/history.ts'
import { age, dateOf } from '../ages.ts'

type BlamedCommit = Blame['commits'][number]

/**
 * For each line of `now` the place of its commit in `blame`, or -1. `text` is what `blame` is about. The user can have
 * changed lines since: all between the first and the last one that differ count as theirs.
 */
export const placeBlame = (lines: ReadonlyArray<number>, text: Text, now: Text): ReadonlyArray<number> => {
  const [old, own] = [text.toJSON(), now.toJSON()]
  const shortest = Math.min(old.length, own.length)
  let start = 0
  while (start < shortest && old[start] === own[start]) start++
  let end = 0
  while (end < shortest - start && old[old.length - 1 - end] === own[own.length - 1 - end]) end++
  return own.map((_, line) => {
    if (line < start) return lines[line] ?? -1
    return line >= own.length - end ? (lines[line - own.length + old.length] ?? -1) : -1
  })
}

class Marker extends GutterMarker {
  /** Null when the line isn't committed. */
  readonly commit: BlamedCommit | null
  /** Whether the line above is of the same commit. Then this one is empty. */
  readonly goesOn: boolean
  constructor(commit: BlamedCommit | null, goesOn: boolean) {
    super()
    this.commit = commit
    this.goesOn = goesOn
  }
  override eq(other: Marker) {
    return other.commit === this.commit && other.goesOn === this.goesOn
  }
  override toDOM() {
    const element = document.createElement('div')
    element.className = 'cm-blamed'
    if (this.commit === null) {
      if (!this.goesOn) element.textContent = 'Not committed'
      return element
    }
    const { at, author, commit, subject } = this.commit
    element.dataset.commit = commit
    element.title = `${subject}\n${author}, ${dateOf(at)}`
    if (this.goesOn) return element
    for (const text of [commit.slice(0, 7), author, age(at)]) {
      const part = document.createElement('span')
      part.textContent = text
      element.append(part)
    }
    return element
  }
}

const look = EditorView.theme({
  '.cm-blame': { borderRight: '1px solid var(--line)' },
  '.cm-blame .cm-gutterElement': { width: '24ch', padding: '0 8px' },
  '.cm-blamed': { display: 'flex', gap: '1ch', height: '100%', whiteSpace: 'nowrap' },
  '.cm-blamed[data-commit]': { cursor: 'pointer' },
  '.cm-blamed[data-commit]:hover': { color: 'var(--accent)' },
  '.cm-blamed span:nth-child(2)': { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' },
})

export interface Blaming {
  readonly blame: Blame
  readonly text: Text
  readonly now: Text
  readonly onPick: (commit: BlamedCommit) => void
}

const markersField = StateField.define<RangeSet<Marker>>({
  create: () => RangeSet.empty,
  update: (markers, { changes, docChanged }) => (docChanged ? markers.map(changes) : markers),
})
const commitOn = (state: EditorState, position: number) => {
  let found: BlamedCommit | null = null
  const { from } = state.doc.lineAt(position)
  state.field(markersField, false)?.between(from, from, (_, __, { commit }) => {
    found = commit
  })
  return found as BlamedCommit | null
}
/** The commit of the line with the cursor. */
export const commitAt = (state: EditorState) => commitOn(state, state.selection.main.head)

const showing = ({ blame, now, onPick, text }: Blaming): Extension => {
  const places = placeBlame(blame.lines, text, now)
  // What follows the last line break is no line to git.
  const lines = now.lines > 1 && now.line(now.lines).length === 0 ? places.slice(0, -1) : places
  const markers = lines.map((place, line): Range<Marker> => {
    const marker = new Marker(blame.commits[place] ?? null, line > 0 && places[line - 1] === place)
    return marker.range(now.line(line + 1).from)
  })
  return [
    markersField.init(() => RangeSet.of(markers)),
    gutter({
      class: 'cm-blame',
      markers: (view) => view.state.field(markersField),
      domEventHandlers: {
        mousedown: (view, { from }, event) => {
          const commit = (event as MouseEvent).button === 0 ? commitOn(view.state, from) : null
          if (commit) onPick(commit)
          return commit !== null
        },
      },
    }),
    look,
  ]
}

/** Every editor has a place for it, in front of its line numbers. */
export const blameSlot = new Compartment()
/** Shows who changed each line, or no longer when null. */
export const withBlame = (blaming: Blaming | null): TransactionSpec => ({
  effects: blameSlot.reconfigure(blaming === null ? [] : showing(blaming)),
})
