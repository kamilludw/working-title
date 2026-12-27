import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'

interface Name {
  readonly from: number
  readonly to: number
  /** All between the quotes, where spaces count. */
  readonly isText: boolean
}

/** The name at a place as a language server sees it. The editor's own word ends at a `#` and at a hyphen. */
export const nameAt = (state: EditorState, at: number): Name | null => {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(at).to, 100) ?? syntaxTree(state)
  // Strings of other languages have prefixes, and are never a name there.
  const isScript = /^(java|type)script$/.test(state.facet(language)?.name ?? '')
  for (const side of [1, -1] as const) {
    const { from, name, to } = tree.resolveInner(at, side)
    if (/^PrivateProperty|^JSXIdentifier$/.test(name)) return { from, to, isText: false }
    const isText = name === 'JSXAttributeValue' || (isScript && name === 'String')
    if (isText && from < at && at < to && to - from > 2) return { from: from + 1, to: to - 1, isText: true }
  }
  const word = state.wordAt(at)
  return word && { from: word.from, to: word.to, isText: false }
}

/** Where to ask about a name: at its first word, by which the backend finds the files that have it. */
export const firstWordOf = (state: EditorState, { from, to }: Name) =>
  from + Math.max(0, state.sliceDoc(from, to).search(/[\p{ID_Continue}$]/u))
