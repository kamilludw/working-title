import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import {
  copyLineDown,
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  moveLineDown,
  moveLineUp,
  toggleComment,
} from '@codemirror/commands'
import {
  bracketMatching,
  foldAll,
  foldCode,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  LanguageDescription,
  syntaxHighlighting,
  unfoldAll,
  unfoldCode,
} from '@codemirror/language'
import {
  gotoLine,
  highlightSelectionMatches,
  searchKeymap,
  selectNextOccurrence,
  selectSelectionMatches,
} from '@codemirror/search'
import { EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  type KeyBinding,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { editorFind, findDown, findUp, openFind } from './editorFind.ts'
import { drawIcon } from './Icon.tsx'
import { languages } from './languages.ts'

const colours = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: 'var(--muted)' },
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.tagName], color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.regexp, tags.inserted, tags.special(tags.string)], color: 'var(--code-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.escape, tags.changed], color: 'var(--code-value)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName], color: 'var(--code-type)' },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.labelName,
      tags.attributeName,
    ],
    color: 'var(--accent)',
  },
  { tag: [tags.link, tags.url], color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.heading, fontWeight: '600', color: 'var(--code-keyword)' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.invalid, tags.deleted], color: 'var(--bad)' },
])

const field = {
  border: '1px solid var(--line)',
  borderRadius: '4px',
  background: 'var(--bg)',
  color: 'inherit',
  font: 'inherit',
  padding: '2px 8px',
}
const look = EditorView.theme({
  '&': { height: '100%', fontSize: '12px', color: 'var(--text)', backgroundColor: 'var(--bg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'ui-monospace, monospace', lineHeight: '1.6' },
  '.cm-content': { caretColor: 'var(--text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  // Under the selection, which is drawn behind the text.
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--panel) 60%, transparent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    background: 'color-mix(in srgb, var(--accent) 28%, transparent)',
  },
  '&.cm-focused .cm-matchingBracket, .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 25%, transparent)',
  },
  '&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket': {
    backgroundColor: 'transparent',
    color: 'var(--bad)',
  },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 30%, transparent)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--warn)' },
  // Also what is in them, as the colours of code can't be read on these.
  '.cm-searchMatch, .cm-searchMatch *': { color: 'var(--text)' },
  '.cm-searchMatch-selected, .cm-searchMatch-selected *': { color: 'var(--bg)' },
  '.cm-specialChar': { color: 'var(--bad)' },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--text)', font: '12px system-ui, sans-serif' },
  '.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-goto-line': { padding: '4px 28px 4px 8px' },
  '.cm-panel .cm-textfield, .cm-panel .cm-button': { ...field, backgroundImage: 'none' },
  '.cm-panel .cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--line)' },
  '.cm-panel.cm-goto-line label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: '12px',
  },
  '.cm-panel .cm-dialog-close': {
    top: '4px',
    right: '8px',
    color: 'var(--muted)',
    fontSize: '16px',
  },
  '.cm-tooltip': { backgroundColor: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '4px' },
})

/** How every text with code in it looks, in light and dark. */
export const codeLook: Extension = [look, syntaxHighlighting(colours)]

const KEYS: ReadonlyArray<KeyBinding> = [
  { key: 'Ctrl-g', run: gotoLine },
  ...closeBracketsKeymap,
  { key: 'Mod-f', run: openFind, scope: 'editor search-panel' },
  { key: 'Mod-g', run: findDown, shift: findUp, scope: 'editor search-panel', preventDefault: true },
  ...searchKeymap,
  ...foldKeymap,
  ...historyKeymap,
  ...defaultKeymap,
  indentWithTab,
]
/** Those worth knowing. Which keys they have is looked up. */
const NAMES: ReadonlyArray<readonly [KeyBinding['run'], string]> = [
  [openFind, 'Find and replace'],
  [gotoLine, 'Go to line'],
  [selectNextOccurrence, 'Cursor at the next match'],
  [selectSelectionMatches, 'Cursors at all matches'],
  [toggleComment, 'Toggle comment'],
  [moveLineUp, 'Move the line up'],
  [moveLineDown, 'Move the line down'],
  [copyLineDown, 'Copy the line down'],
  [indentMore, 'Indent more'],
  [indentLess, 'Indent less'],
  [foldCode, 'Fold'],
  [unfoldCode, 'Unfold'],
  [foldAll, 'Fold all'],
  [unfoldAll, 'Unfold all'],
]
const SIGNS: Record<string, string> = {
  Ctrl: '⌃',
  Mod: '⌘',
  Cmd: '⌘',
  Shift: '⇧',
  Alt: '⌥',
  ArrowUp: '↑',
  ArrowDown: '↓',
}
const inSigns = ({ key, mac = key }: KeyBinding) => {
  const parts = (mac ?? '').split('-')
  const last = parts.pop() ?? ''
  const held = parts.map((part) => SIGNS[part] ?? part).sort((a, b) => '⌃⌘⇧⌥'.indexOf(a) - '⌃⌘⇧⌥'.indexOf(b))
  return held.join('') + (SIGNS[last] ?? last.toUpperCase())
}
/** What the editor's own keys do. */
export const editorShortcuts = NAMES.flatMap(([run, title]) => {
  const binding = KEYS.find((binding) => binding.run === run)
  return binding ? [{ id: title, title, keys: inSigns(binding) }] : []
})
/** What some keys do in the editor, or null. */
export const editorUse = (keys: string) => {
  if (!KEYS.some((binding) => inSigns(binding) === keys)) return null
  const known = editorShortcuts.find((one) => one.keys === keys)
  return `The editor uses ${keys}${known ? `: ${known.title}` : ''}.`
}

/** Folds what goes on below a line. */
export const folding: Extension = [
  foldGutter({
    markerDOM: (open) => {
      const element = document.createElement('div')
      element.className = open ? 'cm-fold' : 'cm-fold cm-folded'
      element.title = open ? 'Fold' : 'Unfold'
      element.append(drawIcon('chevron'))
      return element
    },
  }),
  EditorView.theme({
    '.cm-foldGutter .cm-gutterElement': { width: '14px' },
    '.cm-fold': { display: 'grid', placeItems: 'center', height: '100%', cursor: 'pointer', opacity: '0.75' },
    '.cm-fold svg': { width: '11px', height: '11px', transform: 'rotate(90deg)' },
    '.cm-folded svg': { transform: 'none' },
    '.cm-fold:hover, .cm-folded': { opacity: '1' },
    '.cm-foldPlaceholder': {
      backgroundColor: 'var(--panel)',
      border: '1px solid var(--line)',
      color: 'var(--muted)',
      margin: '0 2px',
      padding: '0 4px',
    },
  }),
]

/** Everything an editor has here. Lines end with `\n` only, so that a file with other endings in it keeps them. */
export const editorSetup: Extension = [
  codeLook,
  // They indent. Elsewhere they go back and forward.
  EditorView.editorAttributes.of({ 'data-own-keys': '⌘[ ⌘]' }),
  EditorState.lineSeparator.of('\n'),
  EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?/g, '\n')),
  EditorState.phrases.of({ go: 'Go' }),
  EditorState.allowMultipleSelections.of(true),
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightActiveLine(),
  highlightSpecialChars(),
  highlightSelectionMatches(),
  history(),
  drawSelection(),
  dropCursor(),
  rectangularSelection(),
  crosshairCursor(),
  indentOnInput(),
  bracketMatching(),
  closeBrackets(),
  editorFind,
  keymap.of(KEYS),
]

/** Files without a language here, but with comments that begin with `#`. */
const HASHED =
  /(?:^|\/)(?:(?:GNUm|M|m)akefile|[^/]+\.mk|justfile|requirements[^/]*\.txt|CODEOWNERS|\.worktreeinclude|\.[^/]*ignore)$/
const hashes = EditorState.languageData.of(() => [{ commentTokens: { line: '#' } }])
const describe = (path: string) => LanguageDescription.matchFilename(languages, path.slice(path.lastIndexOf('/') + 1))
/** Whether files with this name have a language of their own. */
export const isCode = (path: string) => describe(path) !== null
/** Loads the highlighting for a file, by its name, and how its comments begin. */
export const loadLanguage = async (path: string): Promise<Extension> =>
  (await describe(path)?.load()) ?? (HASHED.test(path) ? hashes : [])

/** What a language is usually indented with. Make understands nothing but tabs. */
const usualIndentation = (path: string) =>
  /(?:\.(?:go|mk)|(?:^|\/)(?:GNUm|M|m)akefile)$/.test(path)
    ? '\t'
    : /\.(?:pyi?|rs|php|kts?|java)$/.test(path)
      ? '    '
      : '  '
/** What a level of indentation is in `text`, or else in files with this name: a tab, or some spaces. */
export const indentationOf = (text: string, path: string) => {
  const seen = new Map<string, number>()
  let before = 0
  for (const line of text.split('\n', 2_000)) {
    if (line.trim() === '') continue
    const spaces = line.length - line.replace(/^ +/, '').length
    const step = spaces - before
    const unit = line.startsWith('\t') ? '\t' : step === 2 || step === 4 || step === 8 ? ' '.repeat(step) : null
    if (unit !== null) seen.set(unit, (seen.get(unit) ?? 0) + 1)
    before = spaces
  }
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? usualIndentation(path)
}
export const indentWith = (unit: string): Extension => [
  indentUnit.of(unit),
  EditorState.tabSize.of(unit === '\t' ? 4 : unit.length),
]
