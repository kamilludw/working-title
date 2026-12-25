import { EditorState, type StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { loadLanguage } from '../editor.ts'
import { bufferOf, withHelp, withLanguage } from './buffer.ts'
import { nameOf } from './tabs.ts'

/** An editor for a text that is only to read, where it was `left`. */
export const openReadOnly = (
  parent: HTMLElement,
  path: string,
  text: string,
  left?: { readonly scrollTo: StateEffect<unknown>; readonly cursor: number },
) => {
  const buffer = bufferOf(nameOf(path), { text, version: null })
  const { state } = buffer.update(withHelp(EditorState.readOnly.of(true)), {
    selection: { anchor: Math.min(left?.cursor ?? 0, buffer.doc.length) },
  })
  const view = new EditorView({ state, parent, ...(left && { scrollTo: left.scrollTo }) })
  let isShown = true
  void loadLanguage(path).then(
    (language) => isShown && view.dispatch(withLanguage(language)),
    // Plain text will do.
    () => {},
  )
  return {
    view,
    close: () => {
      isShown = false
      view.destroy()
    },
  }
}
