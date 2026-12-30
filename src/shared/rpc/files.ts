import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, Place, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** Every `path` is relative to the folder of its place, which is itself `''`. */
const at = { place: Place, path: Schema.String }

/** A file that an agent changed, by the change in the chat that names it. */
const Written = Schema.Struct({ threadId: ThreadId, itemId: ItemId, index: Schema.Number })
export type Written = typeof Written.Type

export const FileKind = Schema.Literals(['file', 'folder'])
export type FileKind = typeof FileKind.Type

export const FolderEntry = Schema.Struct({
  name: Schema.String,
  kind: FileKind,
  /** Git leaves it out. */
  ignored: Schema.Boolean,
})
export type FolderEntry = typeof FolderEntry.Type

/** Whether a file is a document that another app shows. Opening any other kind could run it. */
export const opensOutside = (path: string) =>
  /\.(pdf|csv|tsv|docx?|xlsx?|pptx?|pages|numbers|key|rtf|epub|png|jpe?g|gif|webp|avif|heic|tiff?|bmp|ico|psd|mp[34]|m4[av]|mov|webm|wav|aiff?|flac)$/i.test(
    path,
  )

/** Whether a file is a web page, which a browser shows as its author meant it. */
export const isPage = (path: string) => /\.html?$/i.test(path)

/** Stands for the exact bytes of a file. */
export const FileVersion = Schema.String.pipe(Schema.brand('FileVersion'))
export type FileVersion = typeof FileVersion.Type

/**
 * How a file is written, besides its text. Null for what it doesn't tell: an empty one has no line endings, and one with
 * several kinds has them in its text.
 */
export const FileStyle = Schema.Struct({
  bom: Schema.NullOr(Schema.Boolean),
  crlf: Schema.NullOr(Schema.Boolean),
  mode: Schema.NullOr(Schema.Number),
})
export type FileStyle = typeof FileStyle.Type
export const NO_STYLE: FileStyle = { bom: null, crlf: null, mode: null }
/** What `style` tells, and otherwise what was known before. */
export const styleAfter = (style: FileStyle, before: FileStyle): FileStyle => ({
  bom: style.bom ?? before.bom,
  crlf: style.crlf ?? before.crlf,
  mode: style.mode ?? before.mode,
})

export const FileContent = Schema.Union([
  /** Lines end with `\n` when they all end the same way in the file. */
  Schema.TaggedStruct('Text', { text: Schema.String, version: FileVersion, style: FileStyle }),
  /** To look at only: without a version, so nothing can be written in its place. */
  Schema.TaggedStruct('ReadOnly', { text: Schema.String, why: Schema.String }),
  Schema.TaggedStruct('Image', { url: Schema.String }),
  Schema.TaggedStruct('Unreadable', { why: Schema.String }),
  Schema.TaggedStruct('Missing', {}),
])
export type FileContent = typeof FileContent.Type

/** Of the app's last write to a file. What was read before that write has a lower one, and says nothing any more. */
export const WriteNumber = Schema.Number
export const FileNow = Schema.Struct({ content: FileContent, writeNumber: WriteNumber })
export type FileNow = typeof FileNow.Type

export const SaveResult = Schema.Union([
  Schema.TaggedStruct('Saved', { version: FileVersion, writeNumber: WriteNumber }),
  /** Nothing was written: somebody else changed the file first. */
  Schema.TaggedStruct('Changed', { now: FileNow }),
])
export type SaveResult = typeof SaveResult.Type

export const SearchOptions = Schema.Struct({
  matchCase: Schema.Boolean,
  wholeWord: Schema.Boolean,
  regex: Schema.Boolean,
})
export type SearchOptions = typeof SearchOptions.Type

/** Where to search: all below a folder. */
export const SearchFolder = Schema.Struct({
  path: Schema.String,
  /** Whether git leaves it out. Then everything in it is searched. */
  ignored: Schema.Boolean,
})
export type SearchFolder = typeof SearchFolder.Type
export const WHOLE: SearchFolder = { path: '', ignored: false }

export const SearchMatch = Schema.Struct({
  path: Schema.String,
  /** From 1. */
  line: Schema.Number,
  /** The line, or what is around its first match. */
  text: Schema.String,
  /** Where in `text` it matches: from, to. */
  ranges: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
})
export type SearchMatch = typeof SearchMatch.Type

export const SearchResult = Schema.Struct({
  matches: Schema.Array(SearchMatch),
  /** There are more. */
  capped: Schema.Boolean,
})
export type SearchResult = typeof SearchResult.Type

/** A match with all that is needed to replace it. */
export const Replaceable = Schema.Struct({
  /** From 1. */
  line: Schema.Number,
  /** Where it starts in the file's text. */
  from: Schema.Number,
  old: Schema.String,
  /** Of a regular expression, from `$1`. */
  groups: Schema.Array(Schema.String),
  /** What is around it on its line, to show. */
  before: Schema.String,
  after: Schema.String,
})
export type Replaceable = typeof Replaceable.Type
export const LeftOut = Schema.Array(Schema.Struct({ path: Schema.String, why: Schema.String }))
export type LeftOut = typeof LeftOut.Type
export const ReplaceableFiles = Schema.Struct({
  files: Schema.Array(Schema.Struct({ path: Schema.String, version: FileVersion, matches: Schema.Array(Replaceable) })),
  /** The search finds something in these too, but they can't be changed. */
  skipped: LeftOut,
  /** There are more. */
  capped: Schema.Boolean,
})
export type ReplaceableFiles = typeof ReplaceableFiles.Type

/** What to change in the text of a file with that version, first to last. */
export const FileChanges = Schema.Struct({
  path: Schema.String,
  version: FileVersion,
  changes: Schema.Array(Schema.Struct({ from: Schema.Number, to: Schema.Number, insert: Schema.String })),
})
export type FileChanges = typeof FileChanges.Type
export const ReplaceResult = Schema.Struct({
  /** With the versions they have now. */
  done: Schema.Array(Schema.Struct({ path: Schema.String, version: FileVersion, writeNumber: WriteNumber })),
  refused: LeftOut,
})
export type ReplaceResult = typeof ReplaceResult.Type

/** The files of a place. */
export const FilesRpc = RpcGroup.make(
  /** What is in a folder, folders first, now and whenever that changes. One that can't be listed may be back later. */
  Rpc.make('WatchFolder', {
    payload: at,
    success: Schema.Result(Schema.Array(FolderEntry), Rejected),
    error: Rejected,
    stream: true,
  }),
  /** Tells again after each write by the app, also what it told before: somebody may have put that back at once. */
  Rpc.make('WatchFile', { payload: at, success: FileNow, error: Rejected, stream: true }),
  Rpc.make('SaveFile', {
    /** `version`: what the text was made from. Null for a file that isn't there. `style` is for what the disk can't tell. */
    payload: { ...at, text: Schema.String, version: Schema.NullOr(FileVersion), style: FileStyle },
    success: SaveResult,
    error: Rejected,
  }),
  Rpc.make('CreateFile', { payload: { ...at, kind: FileKind }, error: Rejected }),
  /** Gives what the user has to know although it moved. */
  Rpc.make('MoveFile', {
    payload: { ...at, to: Schema.String },
    success: Schema.NullOr(Schema.String),
    error: Rejected,
  }),
  /** Files and folders. They can be put back from the Trash. */
  Rpc.make('TrashFile', { payload: at, error: Rejected }),
  Rpc.make('RevealFile', { payload: at, error: Rejected }),
  /** In the app that the system has for it, but a page in the browser. Only for `opensOutside` and `isPage`. */
  Rpc.make('OpenOutside', { payload: at, error: Rejected }),
  /** For what an agent wrote outside the place's folder, where nothing can be opened by its path. */
  Rpc.make('ReadWritten', {
    payload: Written,
    success: Schema.Struct({ path: Schema.String, text: Schema.String }),
    error: Rejected,
  }),
  Rpc.make('RevealWritten', { payload: Written, error: Rejected }),
  /** In the browser. Only for `isPage`. */
  Rpc.make('OpenWritten', { payload: Written, error: Rejected }),
  /** Every file that git doesn't ignore, separated by `\0`: as one text, tens of thousands arrive at once. */
  Rpc.make('ListFiles', { payload: { place: Place }, success: Schema.String, error: Rejected }),
  /** What a search finds, now and whenever that changes. One that fails can work after the next change, as when a build makes its folder again. */
  Rpc.make('WatchSearch', {
    payload: { place: Place, folder: SearchFolder, query: Schema.String, options: SearchOptions },
    success: Schema.Result(SearchResult, Rejected),
    error: Rejected,
    stream: true,
  }),
  Rpc.make('FindReplaceable', {
    payload: { place: Place, folder: SearchFolder, query: Schema.String, options: SearchOptions },
    success: ReplaceableFiles,
    error: Rejected,
  }),
  /** The same in text that isn't saved. Not in the window: that couldn't stop an expression that takes for ever. */
  Rpc.make('FindInText', {
    payload: { text: Schema.String, query: Schema.String, options: SearchOptions },
    success: Schema.Array(Replaceable),
    error: Rejected,
  }),
  /** Leaves out the files that somebody changed meanwhile. */
  Rpc.make('ReplaceInFiles', {
    payload: { place: Place, files: Schema.Array(FileChanges) },
    success: ReplaceResult,
    error: Rejected,
  }),
)
