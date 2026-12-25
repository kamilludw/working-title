import { invertedEffects, isolateHistory, redoDepth } from '@codemirror/commands'
import {
  type ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type TransactionSpec,
} from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { Change } from '../../shared/edits.ts'
import { type FileStyle, type FileVersion, NO_STYLE, styleAfter } from '../../shared/rpc/files.ts'
import { editorSetup, folding, indentationOf, indentWith } from '../editor.ts'
import { blameSlot } from './blame.ts'
import { changeMarks } from './changeMarks.ts'
import { merge } from './merge.ts'
import { besideUndoable, undoableParts } from './undoable.ts'

export interface OnDisk {
  readonly text: string
  readonly version: FileVersion
  readonly style: FileStyle
}
/** Nothing that can be edited, and why. Null when there is no file. */
export interface NoText {
  readonly text: null
  readonly version: null
  readonly why: string | null
}
/** What a file has now. */
export type Disk = OnDisk | NoText
export const GONE: NoText = { text: null, version: null, why: null }
/** A text, and the version of the file that it was made from. */
export interface Draft {
  readonly text: string
  readonly version: FileVersion | null
  /** Not in drafts of an older app. */
  readonly style?: FileStyle
}

/** What the text in an editor was made from. */
export interface Base {
  readonly version: FileVersion | null
  /** Null when there was no file, and for unsaved text of an earlier run until the file has been read again. */
  readonly text: Text | null
  /** What somebody else has made of the file since, when that can't be merged. The user decides which one stays. */
  readonly theirs: Disk | null
  /** As the file last told. An empty one, or one that is gone, doesn't. */
  readonly style: FileStyle
}
type Origin = Pick<Base, 'version' | 'text' | 'style'>

const setBase = StateEffect.define<Base>()
/** The text was made from this now, which may be older than what is on disk. */
const rebase = StateEffect.define<Origin>()
const rebased = ({ style, text, theirs, version }: Base, on: Origin): Base => {
  const newest = theirs ?? (text && version !== null ? { text: text.toString(), version, style } : GONE)
  return { ...on, theirs: newest.version === on.version ? null : newest }
}
const baseField = StateField.define<Base>({
  create: () => ({ version: null, text: null, theirs: null, style: NO_STYLE }),
  update: (before, { effects }) =>
    effects.reduce((base, effect) => {
      const next = effect.is(setBase) ? effect.value : effect.is(rebase) ? rebased(base, effect.value) : null
      return next ? { ...next, style: styleAfter(next.style, base.style) } : base
    }, before),
  // Without a merge the text lacks what somebody else wrote. The next save must not remove that unasked.
  provide: (field) =>
    invertedEffects.of(({ effects, startState }) =>
      effects.some((effect) => effect.is(rebase)) ? [rebase.of(startState.field(field))] : [],
    ),
})
const nameSlot = new Compartment()
const wrapSlot = new Compartment()
const languageSlot = new Compartment()
const helpSlot = new Compartment()

export const textOf = (text: string) => Text.of(text.split('\n'))
const forName = (name: string): Extension => EditorView.contentAttributes.of({ 'aria-label': name })

const create = (name: string, text: string, base: Base) =>
  EditorState.create({
    doc: textOf(text),
    extensions: [
      blameSlot.of([]),
      editorSetup,
      changeMarks,
      undoableParts,
      folding,
      wrapSlot.of([]),
      indentWith(indentationOf(text, name)),
      nameSlot.of(forName(name)),
      languageSlot.of([]),
      helpSlot.of([]),
      baseField.init(() => base),
    ],
  })

/** An editor for a file that was just read. Its state holds the text, the history and what is on disk. */
export const bufferOf = (name: string, { style = NO_STYLE, text, version }: Draft) =>
  create(name, text, { version, text: textOf(text), theirs: null, style })
/** With unsaved text of an earlier run. */
export const restored = (name: string, { style = NO_STYLE, text, version }: Draft) =>
  create(name, text, { version, text: null, theirs: null, style })

export const baseOf = (buffer: EditorState) => buffer.field(baseField)
export const isUnsaved = (buffer: EditorState) => {
  const { text } = baseOf(buffer)
  return text === null || !buffer.doc.eq(text)
}

export const withLanguage = (language: Extension): TransactionSpec => ({ effects: languageSlot.reconfigure(language) })
/** Whether lines that are too long go on below. */
export const withWrap = (on: boolean): TransactionSpec => ({
  effects: wrapSlot.reconfigure(on ? EditorView.lineWrapping : []),
})
/** What only works while the editor is on screen, such as completions. */
export const withHelp = (help: Extension): TransactionSpec => ({ effects: helpSlot.reconfigure(help) })
/** What `transaction` says about the file on disk. */
export const basesIn = ({ effects }: Transaction) => effects.filter((effect) => effect.is(setBase) || effect.is(rebase))
/** The buffer of an editor that is closed, for another one that goes on with its own cursor and help. */
export const inherit = (buffer: EditorState, own: EditorState) =>
  buffer.update({ selection: own.selection, effects: helpSlot.reconfigure(helpSlot.get(own) ?? []) }).state
export const renamed = (buffer: EditorState, name: string) =>
  buffer.update({ effects: [nameSlot.reconfigure(forName(name)), languageSlot.reconfigure([])] }).state

/** Without the letters at both ends that stay. */
const narrowed = (doc: Text, { from, insert: text, to }: Change): Change => {
  const old = doc.sliceString(from, to)
  const shortest = Math.min(old.length, text.length)
  let start = 0
  while (start < shortest && old[start] === text[start]) start++
  let end = 0
  while (end < shortest - start && old[old.length - 1 - end] === text[text.length - 1 - end]) end++
  return { from: from + start, to: to - end, insert: text.slice(start, text.length - end) }
}
/** Only what is different, so that the rest of the text stays as it is, with what was typed there to undo. */
const differences = (state: EditorState, text: string): ReadonlyArray<Change> => {
  const { doc } = state
  const one = narrowed(doc, { from: 0, to: doc.length, insert: text })
  // By whole lines: a new one that begins like the next would else be put into the middle of that.
  const lines = `${doc.sliceString(one.from, one.to)}${one.insert}`.includes('\n') && merge(doc, doc, textOf(text))
  if (!lines) return [one]
  const changes = lines.map((change) => {
    const letters = narrowed(doc, change)
    // The line that the user is in was wrapped or joined, and all its letters are still there.
    return letters.from === letters.to || letters.insert === '' ? letters : change
  })
  return besideUndoable(state, changes)
}

/** A change by somebody else. Each cursor stays in its line, also one at the start of a line that gets new ones above. */
export const asideOf = ({ doc, selection }: EditorState, changes: ChangeSet): TransactionSpec => {
  const after = changes.apply(doc)
  const isStart = (doc: Text, at: number) => doc.lineAt(at).from === at
  const ranges = selection.ranges.map((range) => {
    const isPushed = range.empty && isStart(doc, range.head) && isStart(after, changes.mapPos(range.head, 1))
    return range.map(changes, isPushed ? 1 : -1)
  })
  const kept = EditorSelection.create(ranges, selection.mainIndex)
  // Naming a selection closes a list of completions.
  return kept.eq(selection.map(changes)) ? { changes } : { changes, selection: kept }
}
/** What makes `text` of the one in an editor. */
export const changeTo = (state: EditorState, text: string) => asideOf(state, state.changes(differences(state, text)))

const settle = (disk: Disk) => {
  const known = disk.text === null ? { text: null, style: NO_STYLE } : { text: textOf(disk.text), style: disk.style }
  return setBase.of({ version: disk.version, theirs: null, ...known })
}
const isSame = (one: Disk, other: Disk) =>
  one.version === other.version && (one.text === null && one.why) === (other.text === null && other.why)

/** What has to happen in an editor when `disk` is what the file has now. Null for nothing. */
export const meet = (buffer: EditorState, disk: Disk): TransactionSpec | null => {
  const base = baseOf(buffer)
  const settled = settle(disk)
  if (disk.version === base.version && (disk.text !== null || disk.why === null))
    return base.theirs || (disk.text !== null && (base.text === null || disk.style.mode !== base.style.mode))
      ? { effects: settled }
      : null
  const asking = setBase.of({ ...base, theirs: disk })
  const isAsked = base.theirs !== null && isSame(disk, base.theirs)
  if (disk.text === null) return isAsked ? null : { effects: asking }
  const text = textOf(disk.text)
  if (buffer.doc.eq(text)) return { effects: settled }
  // Following the disk would leave an undone merge to be redone, and its lines would be there twice.
  if (isUnsaved(buffer) || (base.theirs && redoDepth(buffer) > 0)) {
    if (isAsked) return null
    // A merge would end what can be redone: text of the user that is nowhere else.
    const changes = base.text && redoDepth(buffer) === 0 && merge(base.text, buffer.doc, text)
    if (!changes) return { effects: asking }
    if (changes.length === 0) return { effects: settled }
    return {
      ...asideOf(buffer, buffer.changes(besideUndoable(buffer, changes))),
      effects: [asking, rebase.of({ version: disk.version, text, style: disk.style })],
      annotations: isolateHistory.of('full'),
    }
  }
  return {
    ...changeTo(buffer, disk.text),
    effects: settled,
    // Undo is for what the user did.
    annotations: Transaction.addToHistory.of(false),
  }
}

/** The text of `sent` was written, and may have been changed since. */
export const saved = (buffer: EditorState, sent: EditorState, version: FileVersion): TransactionSpec => {
  const base = baseOf(buffer)
  const written: Base = { version, text: sent.doc, theirs: null, style: base.style }
  // A merge was undone meanwhile, so the text lacks what was in it when it was sent.
  const isOlder = base.version !== baseOf(sent).version
  return { effects: setBase.of(isOlder ? rebased(written, base) : written) }
}
/** The next save replaces what somebody else wrote. */
export const keepMine = (theirs: Disk): TransactionSpec => ({ effects: settle(theirs) })
/** Can be undone, which brings the unsaved text back. */
export const takeTheirs = (buffer: EditorState, theirs: OnDisk): TransactionSpec => ({
  ...changeTo(buffer, theirs.text),
  effects: settle(theirs),
  annotations: isolateHistory.of('full'),
})
