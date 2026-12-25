import { isolateHistory, redo, redoSelection, undo, undoSelection } from '@codemirror/commands'
import { Annotation, type EditorState, type Extension, Prec, type StateCommand, Transaction } from '@codemirror/state'
import { EditorView, type EditorViewConfig, keymap } from '@codemirror/view'
import { asideOf, basesIn, inherit } from './buffer.ts'
import { views } from './useBuffers.ts'

/**
 * The editors that show a file, by its absolute path. There are two when both halves have it. Each has a cursor and folds
 * of its own, and repeats what the other does to the text. The first one is the file's buffer, and has the history.
 */
const editors = new Map<string, ReadonlyArray<EditorView>>()
export const editorsOf = (file: string) => editors.get(file) ?? []

const repeated = Annotation.define<true>()
/** Whether an editor only does what the other one did. */
export const isRepeated = (transaction: Transaction) => transaction.annotation(repeated) === true

const repeat = (transaction: Transaction, view: EditorView) => {
  const effects = basesIn(transaction)
  if (!transaction.docChanged && effects.length === 0) return
  const event = transaction.annotation(Transaction.userEvent)
  const isolated = transaction.annotation(isolateHistory)
  view.dispatch({
    // Only what comes from the disk says something about it.
    ...(effects.length > 0 ? asideOf(view.state, transaction.changes) : { changes: transaction.changes }),
    effects,
    annotations: [
      repeated.of(true),
      Transaction.addToHistory.of(transaction.annotation(Transaction.addToHistory) ?? true),
      ...(event === undefined ? [] : [Transaction.userEvent.of(event)]),
      ...(isolated === undefined ? [] : [isolateHistory.of(isolated)]),
    ],
    // The other one had its say already.
    filter: false,
  })
}

/** Opens an editor of a file. `keep` gets the file's buffer whenever that changes. Returns what closes it. */
export const openEditor = (file: string, config: EditorViewConfig, keep: (buffer: EditorState) => void) => {
  const twin = editorsOf(file)[0]
  const view: EditorView = new EditorView({
    ...config,
    // Next to its twin it starts at the same place.
    ...(!config.scrollTo && twin && { scrollTo: twin.scrollSnapshot() }),
    dispatchTransactions: (transactions, view) => {
      view.update(transactions)
      if (editorsOf(file)[0] === view) keep(view.state)
      for (const transaction of transactions) {
        if (isRepeated(transaction)) continue
        for (const other of editorsOf(file)) if (other !== view) repeat(transaction, other)
      }
    },
  })
  editors.set(file, [...editorsOf(file), view])
  if (!views.has(file)) views.set(file, view)
  const close = () => {
    const wasFirst = editorsOf(file)[0] === view
    const left = editorsOf(file).filter((other) => other !== view)
    if (left.length === 0) editors.delete(file)
    else editors.set(file, left)
    const [heir] = left
    if (views.get(file) === view) {
      if (heir) views.set(file, heir)
      else views.delete(file)
    }
    if (wasFirst && heir) {
      const at = heir.scrollSnapshot()
      heir.setState(inherit(view.state, heir.state))
      heir.dispatch({ effects: at })
    }
    view.destroy()
  }
  return { view, close }
}

/** Undoes or redoes in the editor with the history, and shows it in this one. */
const inHistory =
  (file: string, command: StateCommand) =>
  (view: EditorView): boolean => {
    const [first] = editorsOf(file)
    if (!first || first === view) return false
    const { selection } = first.state
    const at = first.scrollSnapshot()
    const done: Array<Transaction> = []
    command({ state: first.state, dispatch: (transaction) => done.push(transaction) })
    for (const transaction of done) {
      first.dispatch(transaction)
      view.dispatch({ selection: transaction.newSelection, scrollIntoView: true })
      // The user isn't there.
      first.dispatch({
        selection: selection.map(transaction.changes),
        effects: at.map(transaction.changes) ?? [],
        annotations: Transaction.addToHistory.of(false),
      })
    }
    return true
  }
/** Gives the two editors of a file one history. */
export const oneHistory = (file: string): Extension =>
  Prec.highest([
    keymap.of([
      { key: 'Mod-z', run: inHistory(file, undo) },
      { key: 'Mod-y', mac: 'Mod-Shift-z', run: inHistory(file, redo) },
      { key: 'Mod-u', run: inHistory(file, undoSelection) },
      { key: 'Alt-u', mac: 'Mod-Shift-u', run: inHistory(file, redoSelection) },
    ]),
    // From the Edit menu.
    EditorView.domEventHandlers({
      beforeinput: (event, view) => {
        const command = { historyUndo: undo, historyRedo: redo }[event.inputType]
        if (!command || !inHistory(file, command)(view)) return false
        event.preventDefault()
        return true
      },
    }),
  ])
