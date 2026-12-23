import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

/** Code in the app's own colours, light and dark. */
export const codeTheme = [
  EditorView.theme({
    '&': { backgroundColor: 'transparent', color: 'var(--text)', fontSize: '12px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'ui-monospace, monospace', lineHeight: '1.55' },
    '.cm-content': { caretColor: 'var(--text)', padding: '0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--muted)', border: 'none' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 4px', minWidth: '32px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': {
      backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent) !important',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--panel)',
      color: 'var(--text)',
      border: '1px solid var(--line)',
      borderRadius: '6px',
    },
  }),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: [t.keyword, t.modifier, t.operatorKeyword, t.self], color: 'light-dark(#a0359c, #d99be0)' },
      { tag: [t.string, t.special(t.string), t.regexp, t.attributeValue], color: 'light-dark(#1a7032, #9fd08a)' },
      { tag: [t.number, t.bool, t.null, t.atom], color: 'light-dark(#9a5200, #e8b36c)' },
      { tag: [t.comment, t.meta], color: 'var(--muted)', fontStyle: 'italic' },
      {
        tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))],
        color: 'light-dark(#1f5fd0, #86b0ff)',
      },
      { tag: [t.typeName, t.className, t.namespace, t.tagName], color: 'light-dark(#0b6e75, #7fd0d6)' },
      { tag: [t.propertyName, t.attributeName, t.labelName], color: 'light-dark(#7a4a00, #d9c08a)' },
      { tag: t.heading, fontWeight: '600' },
      { tag: t.link, color: 'var(--accent)' },
      { tag: t.emphasis, fontStyle: 'italic' },
      { tag: t.strong, fontWeight: '600' },
      { tag: t.invalid, color: 'var(--bad)' },
    ]),
  ),
]
