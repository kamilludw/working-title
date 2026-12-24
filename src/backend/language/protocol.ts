import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Option, Schema } from 'effect'
import {
  type CodeLocation,
  type CodeSymbol,
  type Completion,
  type FileEdits,
  type Problem,
  Range,
  type Severity,
  type Signature,
} from '../../shared/rpc/language.ts'

/** Servers may leave out a field or say `null`. */
const maybe = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

/** What `schema` makes of an answer, or `otherwise` when that is empty or not what the protocol says. */
const reader = <A, B>(schema: Schema.Decoder<A>, otherwise: B, make: (value: A) => B) => {
  const decode = Schema.decodeUnknownOption(schema)
  return (answer: unknown): B => Option.match(decode(answer), { onNone: () => otherwise, onSome: make })
}

export const uriOf = (path: string) => pathToFileURL(path).href
/** Relative to `root` when it is in there. Null when it isn't a file. */
export const pathOf = (root: string, uri: string): string | null => {
  try {
    const path = fileURLToPath(uri)
    const from = relative(root, path)
    return from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from) ? path : from
  } catch {
    return null
  }
}

/** A pattern for paths, which may be absolute. */
export const readGlob = reader(
  Schema.Union([
    Schema.String,
    Schema.Struct({
      baseUri: Schema.Union([Schema.String, Schema.Struct({ uri: Schema.String })]),
      pattern: Schema.String,
    }),
  ]),
  '**',
  (glob) => {
    if (typeof glob === 'string') return glob
    const { baseUri, pattern } = glob
    return `/${pathOf('/', typeof baseUri === 'string' ? baseUri : baseUri.uri) ?? ''}/${pattern}`
  },
)

const Markup = Schema.Union([
  Schema.String,
  Schema.Struct({ kind: Schema.Literals(['markdown', 'plaintext']), value: Schema.String }),
  Schema.Struct({ language: Schema.String, value: Schema.String }),
])
const markdownOf = (markup: typeof Markup.Type | null | undefined) => {
  if (!markup) return ''
  if (typeof markup === 'string') return markup
  if ('language' in markup) return `\`\`\`${markup.language}\n${markup.value}\n\`\`\``
  // As it is, with nothing in it that means something in Markdown.
  return markup.kind === 'markdown' ? markup.value : markup.value.replace(/[\\`*_[\]<>#|~]/g, '\\$&')
}
export const readHover = reader(
  Schema.Struct({ contents: Schema.Union([Markup, Schema.Array(Markup)]) }),
  '',
  ({ contents }) =>
    (Array.isArray(contents) ? (contents as ReadonlyArray<typeof Markup.Type>) : [contents as typeof Markup.Type])
      .map(markdownOf)
      .join('\n\n')
      .trim(),
)

const SEVERITIES: Readonly<Record<number, Severity>> = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' }
const UNNECESSARY = 1
const Diagnostic = Schema.Struct({
  range: Range,
  message: Schema.String,
  severity: maybe(Schema.Number),
  code: maybe(Schema.Union([Schema.String, Schema.Number])),
  source: maybe(Schema.String),
  tags: maybe(Schema.Array(Schema.Number)),
})
export interface Diagnosed {
  readonly problem: Problem
  /** As the server sent it, which it wants back for its fixes. */
  readonly raw: unknown
}
const readDiagnostic = reader(
  Diagnostic,
  null as Problem | null,
  ({ code, message, range, severity, source, tags }) => ({
    range,
    message,
    severity: SEVERITIES[severity ?? 1] ?? 'error',
    source: [source, code].filter((part) => part !== null && part !== undefined && part !== '').join(' '),
    unused: tags?.includes(UNNECESSARY) ?? false,
  }),
)
const diagnosed = (items: ReadonlyArray<unknown>): ReadonlyArray<Diagnosed> =>
  items.flatMap((raw) => {
    const problem = readDiagnostic(raw)
    return problem ? [{ problem, raw }] : []
  })
/** What a server says by itself. */
export const readPublished = reader(
  Schema.Struct({ uri: Schema.String, version: maybe(Schema.Number), diagnostics: Schema.Array(Schema.Unknown) }),
  null as { uri: string; version: number | null; items: ReadonlyArray<Diagnosed> } | null,
  ({ diagnostics, uri, version }) => ({ uri, version: version ?? null, items: diagnosed(diagnostics) }),
)
/** What it says when asked. */
export const readReport = reader(
  Schema.Struct({ items: Schema.Array(Schema.Unknown) }),
  [] as ReadonlyArray<Diagnosed>,
  ({ items }) => diagnosed(items),
)

const Location = Schema.Struct({ uri: Schema.String, range: Range })
const Target = Schema.Union([Location, Schema.Struct({ targetUri: Schema.String, targetSelectionRange: Range })])
interface Place {
  readonly uri: string
  readonly range: Range
}
const placeOf = (target: typeof Target.Type): Place =>
  'uri' in target ? target : { uri: target.targetUri, range: target.targetSelectionRange }
export const readLocations = reader(
  Schema.Union([Target, Schema.Array(Target)]),
  [] as ReadonlyArray<Place>,
  (answer) =>
    (Array.isArray(answer) ? (answer as ReadonlyArray<typeof Target.Type>) : [answer as typeof Target.Type]).map(
      placeOf,
    ),
)
export const locationIn = (root: string, { range, uri }: Place): CodeLocation | null => {
  const path = pathOf(root, uri)
  return path === null ? null : { path, position: range.start }
}

const TextEdit = Schema.Struct({ range: Range, newText: Schema.String })
const editsOf = (edits: ReadonlyArray<typeof TextEdit.Type>) =>
  edits.map(({ newText, range }) => ({ range, text: newText }))
export const readTextEdits = reader(Schema.Array(TextEdit), [], editsOf)
const WorkspaceEdit = Schema.Struct({
  changes: maybe(Schema.Record(Schema.String, Schema.Array(TextEdit))),
  documentChanges: maybe(
    Schema.Array(Schema.Struct({ textDocument: Schema.Struct({ uri: Schema.String }), edits: Schema.Array(TextEdit) })),
  ),
})
/** Null when it isn't about text in files, such as one that renames a file. */
export const readWorkspaceEdit = (root: string, answer: unknown): ReadonlyArray<FileEdits> | null =>
  reader(WorkspaceEdit, null as ReadonlyArray<FileEdits> | null, ({ changes, documentChanges }) => {
    const all = documentChanges
      ? documentChanges.map(({ edits, textDocument }) => [textDocument.uri, edits] as const)
      : Object.entries(changes ?? {})
    const files = new Map<string, FileEdits>()
    for (const [uri, edits] of all) {
      const path = pathOf(root, uri)
      if (path === null) return null
      if (edits.length > 0) files.set(path, { path, edits: [...(files.get(path)?.edits ?? []), ...editsOf(edits)] })
    }
    return [...files.values()]
  })(answer)

const CompletionItem = Schema.Struct({
  label: Schema.String,
  kind: maybe(Schema.Number),
  detail: maybe(Schema.String),
  labelDetails: maybe(Schema.Struct({ detail: maybe(Schema.String), description: maybe(Schema.String) })),
  documentation: maybe(Markup),
  sortText: maybe(Schema.String),
  filterText: maybe(Schema.String),
  insertText: maybe(Schema.String),
  textEdit: maybe(Schema.Union([TextEdit, Schema.Struct({ newText: Schema.String, insert: Range, replace: Range })])),
  additionalTextEdits: maybe(Schema.Array(TextEdit)),
})
export type CompletionItem = typeof CompletionItem.Type
const readItem = reader(CompletionItem, null as CompletionItem | null, (item) => item)
const Items = Schema.Array(Schema.Unknown)
const listed = (items: ReadonlyArray<unknown>) =>
  items.flatMap((raw) => {
    const item = readItem(raw)
    return item ? [{ item, raw }] : []
  })
export const readCompletions = reader(
  Schema.Union([Items, Schema.Struct({ items: Items, isIncomplete: maybe(Schema.Boolean) })]),
  { items: [] as ReturnType<typeof listed>, complete: true },
  (answer) =>
    'items' in answer
      ? { items: listed(answer.items), complete: answer.isIncomplete !== true }
      : { items: listed(answer), complete: true },
)
/** From the protocol's numbers to the names of CodeMirror's icons. */
const COMPLETION_KINDS =
  'text method function method variable variable class interface namespace property constant constant enum keyword text constant text text text enum constant class text keyword type'.split(
    ' ',
  )
export const completionOf = (item: CompletionItem): Completion => {
  const { detail, insertText, kind, label, labelDetails, textEdit } = item
  return {
    label,
    kind: COMPLETION_KINDS[(kind ?? 1) - 1] ?? 'text',
    // The type, or where it is imported from.
    detail: labelDetails?.description || labelDetails?.detail || detail || '',
    text: textEdit?.newText ?? insertText ?? label,
    replaces: textEdit ? ('range' in textEdit ? textEdit.range : textEdit.insert) : null,
  }
}
export const describeItem = (language: string, answer: unknown) => {
  const item = readItem(answer)
  const detail = item?.detail ? `\`\`\`${language}\n${item.detail}\n\`\`\`\n\n` : ''
  return {
    documentation: `${detail}${markdownOf(item?.documentation)}`.trim(),
    edits: editsOf(item?.additionalTextEdits ?? []),
  }
}

const Parameter = Schema.Struct({
  label: Schema.Union([Schema.String, Schema.Tuple([Schema.Number, Schema.Number])]),
})
export const readSignature = reader(
  Schema.Struct({
    signatures: Schema.Array(
      Schema.Struct({
        label: Schema.String,
        documentation: maybe(Markup),
        parameters: maybe(Schema.Array(Parameter)),
        activeParameter: maybe(Schema.Number),
      }),
    ),
    activeSignature: maybe(Schema.Number),
    activeParameter: maybe(Schema.Number),
  }),
  null as Signature | null,
  ({ activeParameter, activeSignature, signatures }) => {
    const signature = signatures[activeSignature ?? 0] ?? signatures[0]
    if (!signature) return null
    const about = signature.documentation
    const label = signature.parameters?.[signature.activeParameter ?? activeParameter ?? 0]?.label
    const from = typeof label === 'string' ? signature.label.indexOf(label) : -1
    return {
      label: signature.label,
      parameter: typeof label === 'object' ? label : from < 0 || !label ? null : ([from, from + label.length] as const),
      documentation: typeof about === 'string' ? about : (about?.value ?? ''),
    }
  },
)

/** From the protocol's numbers. */
const SYMBOL_KINDS =
  'file module namespace package class method property field constructor enum interface function variable constant string number boolean array object key null enum-member struct event operator type'.split(
    ' ',
  )
const symbolKind = (kind: number) => SYMBOL_KINDS[kind - 1] ?? ''
interface DocumentSymbol {
  readonly name: string
  readonly kind: number
  readonly selectionRange: Range
  readonly children?: ReadonlyArray<DocumentSymbol> | null
}
const DocumentSymbol: Schema.Codec<DocumentSymbol> = Schema.Struct({
  name: Schema.String,
  kind: Schema.Number,
  selectionRange: Range,
  children: maybe(Schema.Array(Schema.suspend((): Schema.Codec<DocumentSymbol> => DocumentSymbol))),
})
const SymbolInformation = Schema.Struct({
  name: Schema.String,
  kind: Schema.Number,
  containerName: maybe(Schema.String),
  // Without a range the server would have to be asked again; the start of the file will do.
  location: Schema.Struct({ uri: Schema.String, range: maybe(Range) }),
})
const START = { line: 0, character: 0 }
const flatten = (path: string, symbols: ReadonlyArray<DocumentSymbol>, container: string): ReadonlyArray<CodeSymbol> =>
  symbols.flatMap(({ children, kind, name, selectionRange }) => [
    { name, kind: symbolKind(kind), container, location: { path, position: selectionRange.start } },
    ...flatten(path, children ?? [], name),
  ])
/** The symbols of the file at `path`, or of the project. */
export const readSymbols = (root: string, path: string, answer: unknown): ReadonlyArray<CodeSymbol> =>
  reader(
    Schema.Union([Schema.Array(DocumentSymbol), Schema.Array(SymbolInformation)]),
    [] as ReadonlyArray<CodeSymbol>,
    (symbols) => {
      const isInformation = (all: typeof symbols): all is ReadonlyArray<typeof SymbolInformation.Type> =>
        all[0] !== undefined && 'location' in all[0]
      if (!isInformation(symbols)) return flatten(path, symbols, '')
      return symbols.flatMap(({ containerName, kind, location, name }) => {
        const path = pathOf(root, location.uri)
        if (path === null) return []
        const position = location.range?.start ?? START
        return [{ name, kind: symbolKind(kind), container: containerName ?? '', location: { path, position } }]
      })
    },
  )(answer)

/** What a server offers to do about a problem. Those that only run a command of its own are left out. */
export const readActions = reader(
  Schema.Array(Schema.Unknown),
  [] as ReadonlyArray<{ readonly title: string; readonly edit: unknown; readonly raw: unknown }>,
  (actions) =>
    actions.flatMap((raw) => {
      const action = readAction(raw)
      return action === null || action.disabled || typeof action.command === 'string'
        ? []
        : [{ title: action.title, edit: action.edit ?? null, raw }]
    }),
)
const Action = Schema.Struct({
  title: Schema.String,
  edit: Schema.optionalKey(Schema.Unknown),
  command: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Schema.Unknown),
})
const readAction = reader(Action, null as typeof Action.Type | null, (action) => action)
export const readEdit = (answer: unknown) => readAction(answer)?.edit ?? null
