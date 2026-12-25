import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { loadLanguage } from '../editor.ts'
import { bufferOf, withHelp, withLanguage } from './buffer.ts'
import { nameOf } from './tabs.ts'

/** An editor for a text that is only to read. */
export const openReadOnly = (parent: HTMLElement, path: string, text: string) => {
  const { state } = bufferOf(nameOf(path), { text, version: null }).update(withHelp(EditorState.readOnly.of(true)))
  const view = new EditorView({ state, parent })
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
