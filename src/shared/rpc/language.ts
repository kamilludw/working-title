import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { FileChanges, LeftOut, SearchMatch } from './files.ts'

/** Both count from 0; `character` in UTF-16 units, as in a JavaScript string. */
export const Position = Schema.Struct({ line: Schema.Number, character: Schema.Number })
export type Position = typeof Position.Type
export const Range = Schema.Struct({ start: Position, end: Position })
export type Range = typeof Range.Type

export const Severity = Schema.Literals(['error', 'warning', 'info', 'hint'])
export type Severity = typeof Severity.Type
export const Problem = Schema.Struct({
  range: Range,
  severity: Severity,
  message: Schema.String,
  /** Who says so, and the rule or number, such as `ts 2322`. */
  source: Schema.String,
  /** Code that does nothing, such as a variable that isn't used. */
  unused: Schema.Boolean,
})
export type Problem = typeof Problem.Type

export const ServerState = Schema.Union([
  Schema.TaggedStruct('Starting', {}),
  Schema.TaggedStruct('Ready', {}),
  Schema.TaggedStruct('Failed', { why: Schema.String }),
])
export type ServerState = typeof ServerState.Type

/** What the language servers of an open file say about it. */
export const DocumentState = Schema.Struct({
  /** Empty when neither the project nor the user has one for it. Null: none may run, as a stranger's code is checked out. */
  servers: Schema.NullOr(Schema.Array(Schema.Struct({ name: Schema.String, state: ServerState }))),
  /** Characters after which completions and parameters are worth asking for. */
  triggers: Schema.Struct({ completion: Schema.String, signature: Schema.String }),
  /** Each list belongs to the text with that version, which may not be the newest. */
  problems: Schema.Array(Schema.Struct({ version: Schema.Number, items: Schema.Array(Problem) })),
})
export type DocumentState = typeof DocumentState.Type

export const Edit = Schema.Struct({ range: Range, text: Schema.String })
export type Edit = typeof Edit.Type
export const FileEdits = Schema.Struct({ path: Schema.String, edits: Schema.Array(Edit) })
export type FileEdits = typeof FileEdits.Type
/** Changes in some files, which all belong together. */
export const Edits = Schema.Struct({
  files: Schema.Array(FileEdits),
  /** When a server was asked for them, in milliseconds. They don't fit a file that changed since. */
  askedAt: Schema.Number,
})
export type Edits = typeof Edits.Type
/** What was done to a file, with the version that it has since. */
export const Applied = Schema.Struct({
  ...FileChanges.fields,
  /** What each of the changes replaced. */
  olds: Schema.Array(Schema.String),
  /** The lines that are different now. */
  lines: Schema.Array(SearchMatch),
})
export type Applied = typeof Applied.Type

export const CodeLocation = Schema.Struct({
  /** Absolute when it is outside the place's folder. */
  path: Schema.String,
  position: Position,
})
export type CodeLocation = typeof CodeLocation.Type

export const Definition = Schema.Union([
  Schema.TaggedStruct('Inside', CodeLocation.fields),
  /** Outside the place's folder, where nothing can be opened by its path. So its text comes with it. */
  Schema.TaggedStruct('Outside', { ...CodeLocation.fields, text: Schema.String }),
])
export type Definition = typeof Definition.Type

export const Completion = Schema.Struct({
  label: Schema.String,
  /** As CodeMirror calls them: `function`, `variable`, `type` and so on. */
  kind: Schema.String,
  detail: Schema.String,
  text: Schema.String,
  /** What it replaces, when that isn't the word before the cursor. */
  replaces: Schema.NullOr(Range),
})
export type Completion = typeof Completion.Type
export const Completions = Schema.Struct({
  /** To ask for more about one of them. */
  id: Schema.Number,
  items: Schema.Array(Completion),
  /** Whether typing on only leaves fewer of these. */
  complete: Schema.Boolean,
})
export type Completions = typeof Completions.Type

export const Signature = Schema.Struct({
  label: Schema.String,
  /** Where in `label` the parameter is that is being typed. */
  parameter: Schema.NullOr(Schema.Tuple([Schema.Number, Schema.Number])),
  /** Shown as it is, not as Markdown. */
  documentation: Schema.String,
})
export type Signature = typeof Signature.Type

export const CodeSymbol = Schema.Struct({
  name: Schema.String,
  /** `function`, `class` and so on. */
  kind: Schema.String,
  /** What it is part of, or empty. */
  container: Schema.String,
  location: CodeLocation,
})
export type CodeSymbol = typeof CodeSymbol.Type
/** Null: no server may run, as a stranger's code is checked out. */
export const FoundSymbols = Schema.NullOr(
  Schema.Struct({
    symbols: Schema.Array(CodeSymbol),
    /** Who was asked. Null when no file has it. */
    server: Schema.NullOr(Schema.String),
    /** Whether none can be missing. */
    complete: Schema.Boolean,
  }),
)
export type FoundSymbols = typeof FoundSymbols.Type

/** `path` is relative to the folder of the place. */
const at = { place: Place, path: Schema.String }
const where = { ...at, position: Position }

/**
 * What language servers know about the files of a place. They are the project's or the user's own; none is ever
 * installed. Those with a `path` need the file to be open, but for the first and `EditsForMove`, and answer for the text
 * that was sent last.
 */
export const LanguageRpc = RpcGroup.make(
  /** The file is open for as long as somebody listens. This starts its servers. Ends when none is known for it. */
  Rpc.make('OpenDocument', { payload: at, success: DocumentState, error: Rejected, stream: true }),
  /** Gives the version that the text has from now on. */
  Rpc.make('SyncDocument', { payload: { ...at, text: Schema.String }, success: Schema.Number, error: Rejected }),
  /** Stops the servers of the place's folder. Documents have to be opened again. */
  Rpc.make('StopLanguageServers', { payload: { place: Place }, error: Rejected }),
  /** Markdown, or empty. */
  Rpc.make('Hover', { payload: where, success: Schema.String, error: Rejected }),
  Rpc.make('Complete', {
    /** `typed`: the character that led to this, if it did. */
    payload: { ...where, typed: Schema.NullOr(Schema.String) },
    success: Completions,
    error: Rejected,
  }),
  Rpc.make('DescribeCompletion', {
    payload: { ...at, id: Schema.Number, index: Schema.Number },
    success: Schema.Struct({
      /** Markdown, or empty. */
      documentation: Schema.String,
      /** What else has to change in the file, such as an import. */
      edits: Schema.Array(Edit),
    }),
    error: Rejected,
  }),
  Rpc.make('SignatureHelp', { payload: where, success: Schema.NullOr(Signature), error: Rejected }),
  Rpc.make('FindDefinition', { payload: where, success: Schema.NullOr(Definition), error: Rejected }),
  /** `complete`: whether nothing can be missing, such as what uses it in a package that the server hasn't loaded. */
  Rpc.make('FindReferences', {
    payload: where,
    success: Schema.Struct({ matches: Schema.Array(SearchMatch), complete: Schema.Boolean }),
    error: Rejected,
  }),
  Rpc.make('ListSymbols', { payload: at, success: Schema.Array(CodeSymbol), error: Rejected }),
  /** In the whole project, asked from the server of an open file. When that can't tell, as `SearchSymbols`. */
  Rpc.make('FindSymbols', { payload: { ...at, query: Schema.String }, success: FoundSymbols, error: Rejected }),
  /** The same without an open file: from the servers of the files that have `query` in them. */
  Rpc.make('SearchSymbols', {
    payload: { place: Place, query: Schema.String },
    success: FoundSymbols,
    error: Rejected,
  }),
  Rpc.make('RenameSymbol', {
    payload: { ...where, name: Schema.String },
    success: Schema.Struct({ edits: Edits, complete: Schema.Boolean }),
    error: Rejected,
  }),
  /**
   * What has to change, such as imports, once the file or folder at `path` is at `to`: paths are those after that.
   * Asked before it moves, and only from servers that run. Nothing when there are none.
   */
  Rpc.make('EditsForMove', {
    payload: { ...at, to: Schema.String },
    success: Schema.Struct({ edits: Edits, complete: Schema.Boolean }),
    error: Rejected,
  }),
  Rpc.make('FormatDocument', {
    /** `onSave`: only in a style that the project chose, so nothing when there is none. */
    payload: { ...at, tabSize: Schema.Number, insertSpaces: Schema.Boolean, onSave: Schema.Boolean },
    success: Schema.Array(Edit),
    error: Rejected,
  }),
  Rpc.make('QuickFixes', {
    payload: { ...at, range: Range },
    success: Schema.Array(Schema.Struct({ title: Schema.String, edits: Edits })),
    error: Rejected,
  }),
  /** Changes files on disk: all, or none when one of them isn't as it was. With `skips`, all that are, and `refused` has the others. */
  Rpc.make('ApplyEdits', {
    payload: { place: Place, edits: Edits, skips: Schema.Boolean },
    success: Schema.Struct({ applied: Schema.Array(Applied), refused: LeftOut }),
    error: Rejected,
  }),
)
