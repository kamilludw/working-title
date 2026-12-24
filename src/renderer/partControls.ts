import { standardKeymap } from '@codemirror/commands'
import { getChunks, goToNextChunk, goToPreviousChunk } from '@codemirror/merge'
import { type EditorState, type Extension, Prec } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap } from '@codemirror/view'
import type { CommandId } from '../shared/commands.ts'
import type { Part } from '../shared/rpc/parts.ts'
import { isCommand, withKeys } from './commands.ts'
import { drawIcon, type IconName } from './Icon.tsx'
import { chosenOf, partsOf, type Shown } from './parts.ts'

export type Taking = 'stage' | 'unstage' | 'discard'
/** What can be done with parts of a diff. */
export interface PartActions {
  readonly ways: ReadonlyArray<Taking>
  readonly take: (how: Taking, parts: ReadonlyArray<Part>) => void
}

const LOOKS: Readonly<Record<Taking, { readonly icon: IconName; readonly name: string }>> = {
  stage: { icon: 'plus', name: 'Stage' },
  unstage: { icon: 'minus', name: 'Unstage' },
  discard: { icon: 'undo', name: 'Discard' },
}

/** The selected lines, counted from 0. Null when nothing is selected. */
const selectedLines = ({ doc, selection: { main } }: EditorState) => {
  if (main.empty) return null
  const last = doc.lineAt(main.to)
  // Selecting whole lines ends at the start of the next.
  const to = last.from === main.to ? last.number - 1 : last.number
  return { from: doc.lineAt(main.from).number - 1, to }
}

/** For a diff that shows `shown`. `latest` gives what can be done now. */
export const makePartControls = (shown: Shown, latest: () => PartActions | null) => {
  const partsIn = (state: EditorState, how: Taking) => {
    const chosen = selectedLines(state)
    const all = partsOf(state, shown)
    if (chosen !== null)
      return all.flatMap((part) => chosenOf(part, chosen, shown, how !== 'stage', state.doc.lines) ?? [])
    const line = state.doc.lineAt(state.selection.main.head).number - 1
    // Lines that are gone belong to the next one, or at the end of the file to the last.
    const start = ({ after }: Part) =>
      after.from === after.to ? Math.min(after.from, state.doc.lines - 1) : after.from
    return shown === 'both'
      ? all.filter((part) => start(part) <= line && line < Math.max(part.after.to, start(part) + 1)).slice(0, 1)
      : all
  }
  const run = (pick: (ways: ReadonlyArray<Taking>) => Taking | undefined) => (view: EditorView) => {
    const actions = latest()
    const how = actions && pick(actions.ways)
    if (!how) return false
    const parts = partsIn(view.state, how)
    if (parts.length === 0) return true
    actions.take(how, parts)
    // What is selected would become other lines, and the next press would take those.
    const { main } = view.state.selection
    if (!main.empty) view.dispatch({ selection: { anchor: main.from } })
    return true
  }
  const takeSelected = (how: Taking) => run((ways) => ways.find((way) => way === how))
  const COMMANDS: ReadonlyArray<readonly [CommandId, (view: EditorView) => boolean]> = [
    ['take-part', run((ways) => ways.find((way) => way !== 'discard'))],
    ['discard-part', takeSelected('discard')],
    ['next-change', goToNextChunk],
    ['previous-change', goToPreviousChunk],
  ]

  /** Of the change that the old lines at `button` belong to. */
  const takeAt = (view: EditorView, button: HTMLElement, how: Taking) => {
    const old = button.closest<HTMLElement>('.cm-deletedChunk')
    if (!old) return
    const at = view.posAtDOM(old)
    const index = getChunks(view.state)?.chunks.findIndex(({ fromB }) => fromB === at) ?? -1
    const part = partsOf(view.state, shown)[index]
    if (part) latest()?.take(how, [part])
  }

  const iconButton = (how: Taking) => {
    const button = document.createElement('button')
    const { icon, name } = LOOKS[how]
    button.type = 'button'
    // Every change has them, and there are keys.
    button.tabIndex = -1
    button.ariaLabel = `${name} this change`
    button.title = withKeys(name, how === 'discard' ? 'discard-part' : 'take-part')
    button.append(drawIcon(icon))
    button.onmousedown = (event) => event.preventDefault()
    button.onclick = () => {
      const editor = button.closest<HTMLElement>('.cm-editor')
      const view = editor && EditorView.findFromDOM(editor)
      if (view) takeAt(view, button, how)
    }
    return button
  }

  return {
    /** For `unifiedMergeView`, which asks for one that accepts and one that rejects. */
    mergeControls: (kind: 'accept' | 'reject') => {
      const how = latest()?.ways.find((way) => (way === 'discard') === (kind === 'reject'))
      return how ? iconButton(how) : document.createElement('span')
    },
    /** What can be done with the selected lines. */
    forSelection: (state: EditorState) =>
      (latest()?.ways ?? [])
        .filter((how) => partsIn(state, how).length > 0)
        .map((how) => ({ name: LOOKS[how].name, run: takeSelected(how) })),
    extension: [
      // Before the usual keys, which have ⌫ too.
      Prec.high(
        EditorView.domEventHandlers({
          keydown: (event, view) => COMMANDS.some(([id, run]) => isCommand(event, id) && run(view)),
        }),
      ),
      keymap.of(standardKeymap),
      highlightActiveLine(),
      EditorView.theme({
        // Says where the keys work.
        '.cm-activeLine': { backgroundColor: 'transparent' },
        '&.cm-focused .cm-activeLine': { boxShadow: 'inset 2px 0 var(--accent)' },
        '.cm-deletedChunk .cm-chunkButtons': {
          display: 'flex',
          gap: '4px',
          insetInlineEnd: '4px',
          zIndex: '1',
          font: '12px system-ui, sans-serif',
        },
        '.cm-chunkButtons button': {
          padding: '3px',
          color: 'var(--muted)',
          cursor: 'default',
          backgroundColor: 'var(--bg)',
          border: '1px solid var(--line)',
          borderRadius: '4px',
          margin: '0',
        },
        '.cm-chunkButtons button:hover': { color: 'var(--text)', backgroundColor: 'var(--panel)' },
        '.cm-chunkButtons svg': { width: '12px', height: '12px' },
      }),
    ] satisfies Extension,
  }
}
