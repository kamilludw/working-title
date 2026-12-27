import {
  acceptCompletion,
  autocompletion,
  type Completion as Choice,
  type CompletionContext,
  type CompletionResult,
  completionStatus,
  pickedCompletion,
} from '@codemirror/autocomplete'
import { type Diagnostic, forEachDiagnostic, lintGutter, setDiagnostics } from '@codemirror/lint'
import { EditorState, type Extension, Prec, StateEffect, StateField, type Text } from '@codemirror/state'
import { EditorView, hoverTooltip, keymap, showTooltip, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { isPackage } from '../../shared/paths.ts'
import type { Completion, Severity, Signature } from '../../shared/rpc/language.ts'
import { isRepeated } from '../files/twins.ts'
import { offsetIn, openDocuments, positionIn } from './documents.ts'
import { nameAt } from './name.ts'

/** Draws Markdown in an element, until the returned function is called. */
export type ShowProse = (element: HTMLElement, markdown: string) => () => void

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/u
/** With what a word leaves out of `#count` or `aria-label`. */
const LONGER = /(?:#|(?:[\p{L}\p{N}_$]+-)+)[\p{L}\p{N}_$]*/u
const WHOLE_WORD = /^[\p{L}\p{N}_$]*$/u

const proseBox = (show: ShowProse, markdown: string) => {
  const dom = document.createElement('div')
  dom.className = 'cm-prose'
  return { dom, destroy: show(dom, markdown) }
}

const hover = (file: string, show: ShowProse) =>
  hoverTooltip(async (view, at) => {
    const word = nameAt(view.state, at)
    const known = openDocuments.get(file)
    if (!word || !known?.state()?.servers?.length) return null
    const answer = await known.ask((client, open) =>
      client('Hover', { ...open, position: positionIn(view.state.doc, at) }),
    )
    if (answer._tag === 'Failed' || answer.value === '' || !answer.doc.eq(view.state.doc)) return null
    return { pos: word.from, end: word.to, above: true, create: () => proseBox(show, answer.value) }
  })

/** Puts a completion in, and then what else it needs, such as its import. */
const accept = (file: string, id: number, index: number, item: Completion, doc: Text, asked: number, word: number) =>
  ((view, choice, from, to) => {
    const { replaces, text } = item
    // What was typed since is all in the word itself.
    const start = replaces ? from - (word - offsetIn(doc, replaces.start)) : from
    const end = replaces ? Math.min(view.state.doc.length, to + Math.max(0, offsetIn(doc, replaces.end) - asked)) : to
    view.dispatch({
      changes: { from: start, to: end, insert: text },
      selection: { anchor: start + text.length },
      annotations: pickedCompletion.of(choice),
      userEvent: 'input.complete',
      scrollIntoView: true,
    })
    void openDocuments
      .get(file)
      ?.ask((client, open) => client('DescribeCompletion', { ...open, id, index }))
      .then((answer) => {
        if (answer._tag === 'Failed' || answer.value.edits.length === 0) return
        const changes = answer.value.edits.map(({ range, text }) => ({
          from: offsetIn(doc, range.start),
          to: offsetIn(doc, range.end),
          insert: text,
        }))
        const before = Math.max(...changes.map(({ to }) => to))
        // They are for the text as it was, so only for a part that still is.
        if (before <= start && view.state.doc.slice(0, before).eq(doc.slice(0, before))) view.dispatch({ changes })
      })
  }) satisfies Choice['apply']

const complete =
  (file: string, show: ShowProse) =>
  async (context: CompletionContext): Promise<CompletionResult | null> => {
    const known = openDocuments.get(file)
    const state = known?.state()
    if (!known || !state?.servers?.length) return null
    const word = context.matchBefore(WORD)
    const before = context.state.sliceDoc(context.pos - 1, context.pos)
    const typed = !word && before !== '' && state.triggers.completion.includes(before) ? before : null
    if (!context.explicit && !word && typed === null) return null
    const { doc } = context.state
    const answer = await known.ask((client, open) =>
      client('Complete', { ...open, position: positionIn(doc, context.pos), typed }),
    )
    if (context.aborted || answer._tag === 'Failed' || !answer.doc.eq(doc)) return null
    const { complete, id, items } = answer.value
    const longer = context.matchBefore(LONGER)
    const left = longer?.text.slice(0, (word?.from ?? context.pos) - longer.from) ?? ''
    // The servers count that as part of the name, but don't say that they replace it.
    const name = items.some(({ text }) => left && text.startsWith(left)) ? longer : word
    const from = name?.from ?? context.pos
    const start = name?.text ?? ''
    return {
      from,
      options: items.map((item, index) => ({
        label: item.label,
        type: item.kind,
        detail: item.detail,
        sortText: String(index).padStart(4, '0'),
        apply: accept(file, id, index, item, doc, context.pos, from),
        info: async () => {
          const more = await known.ask((client, open) => client('DescribeCompletion', { ...open, id, index }))
          return more._tag === 'Failed' || more.value.documentation === ''
            ? null
            : proseBox(show, more.value.documentation)
        },
      })),
      // The others were left out already.
      ...(complete && {
        validFor: (text: string) => text.startsWith(start) && WHOLE_WORD.test(text.slice(start.length)),
      }),
    }
  }

const setSignature = StateEffect.define<{ readonly pos: number; readonly signature: Signature } | null>()
const signatureField = StateField.define<{ readonly pos: number; readonly signature: Signature } | null>({
  create: () => null,
  update: (shown, { changes, effects }) => {
    const effect = effects.findLast((effect) => effect.is(setSignature))
    if (effect) return effect.value
    return shown && { ...shown, pos: changes.mapPos(shown.pos) }
  },
  provide: (field) =>
    showTooltip.from(
      field,
      (shown) => shown && { pos: shown.pos, above: true, create: () => signatureBox(shown.signature) },
    ),
})
const signatureBox = ({ documentation, label, parameter }: Signature) => {
  const dom = document.createElement('div')
  dom.className = 'cm-signature'
  dom.setAttribute('role', 'status')
  const [from, to] = parameter ?? [0, 0]
  const now = document.createElement('b')
  now.textContent = label.slice(from, to)
  dom.append(label.slice(0, from), now, label.slice(to))
  const [first] = documentation.split('\n\n')
  if (first) {
    const about = document.createElement('p')
    about.textContent = first
    dom.append(about)
  }
  return { dom }
}
const askSignature = async (file: string, view: EditorView) => {
  const known = openDocuments.get(file)
  if (!known) return
  const { doc, selection } = view.state
  const before = view.state.field(signatureField, false)
  const answer = await known.ask((client, open) =>
    client('SignatureHelp', { ...open, position: positionIn(doc, selection.main.head) }),
  )
  // It has been asked again since, or there is another file here.
  if (view.state.doc !== doc || !view.state.selection.eq(selection) || openDocuments.get(file) !== known) return
  const signature = answer._tag === 'Answer' ? answer.value : null
  const shown = view.state.field(signatureField, false)
  // Closed meanwhile, or there was never one.
  if (!shown && (before || !signature)) return
  view.dispatch({
    effects: setSignature.of(signature && { signature, pos: shown?.pos ?? selection.main.head }),
  })
}
const signatureHelp = (file: string): Extension => [
  signatureField,
  ViewPlugin.define((view) => {
    let gone = false
    const ask = () => void askSignature(file, view)
    // An update may not lead to another one at once.
    const later = (work: () => void) => queueMicrotask(() => gone || work())
    return {
      update: (update: ViewUpdate) => {
        const isShown = update.state.field(signatureField) !== null
        if (update.focusChanged && !view.hasFocus && isShown)
          return later(() => view.dispatch({ effects: setSignature.of(null) }))
        if (!update.docChanged && !(update.selectionSet && isShown)) return
        const { head } = update.state.selection.main
        const typed = update.transactions.some((transaction) => transaction.isUserEvent('input.type'))
        const before = update.state.sliceDoc(Math.max(0, head - 1), head)
        const triggers = openDocuments.get(file)?.state()?.triggers.signature ?? ''
        if (isShown || (typed && before !== '' && triggers.includes(before))) later(ask)
      },
      destroy: () => {
        gone = true
      },
    }
  }),
  // Before the completions, which take Escape also while they only look for some.
  Prec.highest(
    keymap.of([
      {
        key: 'Mod-Shift-Space',
        run: (view) => {
          void askSignature(file, view)
          return true
        },
      },
      {
        key: 'Escape',
        run: (view) => {
          if (!view.state.field(signatureField) || completionStatus(view.state) === 'active') return false
          view.dispatch({ effects: setSignature.of(null) })
          return true
        },
      },
    ]),
  ),
]

const underline = (colour: string) => ({
  backgroundImage: 'none',
  textDecoration: `underline wavy 1px ${colour}`,
  textUnderlineOffset: '3px',
  textDecorationSkipInk: 'none',
})
const code = { fontFamily: 'ui-monospace, monospace', fontSize: '12px' }
const look = EditorView.theme({
  '.cm-lintRange-error': underline('var(--bad)'),
  '.cm-lintRange-warning': underline('var(--warn)'),
  '.cm-lintRange-info': underline('var(--accent)'),
  '.cm-lintRange-hint': { backgroundImage: 'none' },
  '.cm-lintRange-active': { backgroundColor: 'transparent' },
  '.cm-lintRange.cm-unused': { opacity: '0.55' },
  '.cm-gutter-lint': { width: '10px' },
  '.cm-gutter-lint .cm-gutterElement': { display: 'grid', placeItems: 'center', padding: '0' },
  '.cm-lint-marker': { width: '6px', height: '6px', borderRadius: '50%', content: '""' },
  '.cm-lint-marker-error': { content: '""', backgroundColor: 'var(--bad)' },
  '.cm-lint-marker-warning': { content: '""', backgroundColor: 'var(--warn)' },
  '.cm-lint-marker-info': { content: '""', backgroundColor: 'var(--accent)' },
  '.cm-tooltip': { boxShadow: '0 6px 24px rgb(0 0 0 / 0.2)', color: 'var(--text)', fontSize: '12px' },
  '.cm-tooltip-section:not(:first-child)': { borderTop: '1px solid var(--line)' },
  '.cm-diagnostic': { padding: '4px 10px', border: 'none', whiteSpace: 'pre-wrap', maxWidth: '36rem' },
  '.cm-diagnostic-error .cm-diagnosticText': { color: 'var(--bad)' },
  '.cm-diagnostic-warning .cm-diagnosticText': { color: 'var(--warn)' },
  '.cm-diagnosticSource': { fontSize: '11px', opacity: '1', color: 'var(--muted)' },
  '.cm-prose': { maxWidth: '36rem', maxHeight: '18rem', overflow: 'auto', padding: '6px 10px' },
  '.cm-prose pre, .cm-prose pre code': { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  '.cm-signature': { ...code, maxWidth: '36rem', padding: '4px 10px', whiteSpace: 'pre-wrap' },
  '.cm-signature b': { color: 'var(--accent)' },
  '.cm-signature p': { color: 'var(--muted)', font: '12px system-ui, sans-serif' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { ...code, maxHeight: '15em' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { background: 'var(--line)', color: 'var(--text)' },
  '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--accent)' },
  '.cm-completionDetail': { fontStyle: 'normal', color: 'var(--muted)' },
  '.cm-completionIcon': { color: 'var(--muted)', opacity: '1', width: '1em', paddingRight: '8px' },
  '.cm-dialog label': { fontSize: '12px' },
  '.cm-tooltip.cm-completionInfo': { padding: '0', maxWidth: '24rem', whiteSpace: 'normal' },
})

/** While that isn't known yet, whoever asks waits for it. */
const hasServers = (file: string) => {
  const known = openDocuments.get(file)
  return known !== undefined && (known.isPending() || Boolean(known.state()?.servers?.length))
}

/** What language servers add to the editor of a file while it is on screen. */
export const languageHelp = (
  file: string,
  { goToDefinition, showProse }: { readonly showProse: ShowProse; readonly goToDefinition: (at: number) => void },
): Extension => [
  look,
  lintGutter(),
  EditorView.updateListener.of(({ changes, docChanged, transactions }) => {
    if (docChanged && !transactions.some(isRepeated)) openDocuments.get(file)?.changed(changes.desc)
  }),
  hover(file, showProse),
  signatureHelp(file),
  autocompletion({ override: [complete(file, showProse)] }),
  // Before the one that indents.
  Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
  // Another cursor is added with ⌥ then.
  EditorView.clickAddsSelectionRange.of((event) => (hasServers(file) ? event.altKey : event.metaKey)),
  EditorView.domEventHandlers({
    mousedown: (event, view) => {
      if (!event.metaKey || event.button !== 0 || !hasServers(file)) return false
      const at = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (at === null) return false
      event.preventDefault()
      goToDefinition(at)
      return true
    },
  }),
  // The packages of several projects can be the same files on disk.
  EditorState.readOnly.of(isPackage(file)),
]

/** Shows what is known of a file now. */
export const drawProblems = (file: string, view: EditorView) => {
  const placed = openDocuments.get(file)?.placed()
  if (!placed) return
  const diagnostics = placed.map(
    ({ from, problem, to }): Diagnostic => ({
      from,
      to,
      severity: problem.severity,
      message: problem.message,
      source: problem.source,
      ...(problem.unused && { markClass: 'cm-unused' }),
    }),
  )
  view.dispatch(setDiagnostics(view.state, diagnostics))
}

export interface Shown {
  readonly from: number
  readonly to: number
  readonly severity: Severity
  readonly message: string
  readonly source: string
}
/** The problems in an editor at their places now, first to last. Hints are only drawn. */
export const problemsIn = (state: EditorState): ReadonlyArray<Shown> => {
  const all: Array<Shown> = []
  forEachDiagnostic(state, ({ message, severity, source = '' }, from, to) => {
    if (severity !== 'hint') all.push({ from, to, severity, message, source })
  })
  return all.sort((a, b) => a.from - b.from || a.to - b.to)
}
