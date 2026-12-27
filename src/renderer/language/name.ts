import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'

/** The name at a place as a language server sees it. The editor's own word ends at a `#` and at a hyphen. */
export const nameAt = (state: EditorState, at: number): { readonly from: number; readonly to: number } | null => {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(at).to, 100) ?? syntaxTree(state)
  // Strings of other languages have prefixes, and are never a name there.
  const isScript = /^(java|type)script$/.test(state.facet(language)?.name ?? '')
  for (const side of [1, -1] as const) {
    const { from, name, to } = tree.resolveInner(at, side)
    if (/^PrivateProperty|^JSXIdentifier$/.test(name)) return { from, to }
    const isText = name === 'JSXAttributeValue' || (isScript && name === 'String')
    if (isText && from < at && at < to && to - from > 2) return { from: from + 1, to: to - 1 }
  }
  return state.wordAt(at)
}
