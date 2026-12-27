/**
 * A language server in which every word is a symbol, with a `#` in front of it, and `def word` its definition. BAD is an error, MEH a warning and
 * CRASH the end. It logs what it is told, one JSON message a line. Uses, moves and symbols of the project wait while there is a file with the
 * log's name and `.hold`, or only what that says. As gopls does, it leaves out other Go modules, unless there is a `go.work`. Without `formats` it says it can format, and then answers null, as Biome does when that is off. Without `symbols` it can't tell where any name is, as linters can't.
 */
const { appendFileSync, existsSync, readdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { formats, log, pull, symbols: hasSymbols, versions } = JSON.parse(process.argv[2])
const root = process.cwd()
const texts = new Map()
const send = (message) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n')
  process.stdout.write(body)
}
const filesIn = (folder) =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.name === 'node_modules' || entry.name === '.git') return []
    if (existsSync(join(path, 'go.mod')) && !existsSync(join(root, 'go.work'))) return []
    return entry.isDirectory() ? filesIn(path) : /\.(ts|go)$/.test(path) ? [path] : []
  })
const textOf = (uri) => texts.get(uri)?.text ?? readFileSync(fileURLToPath(uri), 'utf8')
const all = () => filesIn(root).map((path) => pathToFileURL(path).href)
const find = (text, pattern) =>
  text.split('\n').flatMap((line, number) =>
    [...line.matchAll(pattern)].map((match) => {
      const at = match.index + match[0].length - (match[1] ?? match[0]).length
      return {
        word: match[1] ?? match[0],
        range: {
          start: { line: number, character: at },
          end: { line: number, character: match.index + match[0].length },
        },
      }
    }),
  )
const wordAt = ({ position, textDocument }) =>
  find(textOf(textDocument.uri), /#?\w+/g).find(
    ({ range }) =>
      range.start.line === position.line &&
      range.start.character <= position.character &&
      position.character <= range.end.character,
  )?.word
const every = (word) =>
  all().map((uri) => [
    uri,
    find(textOf(uri), /#?\w+/g)
      .filter((one) => one.word === word)
      .map(({ range }) => range),
  ])
const problems = (uri) =>
  find(textOf(uri), /BAD|MEH/g).map(({ range, word }) => ({
    range,
    severity: word === 'BAD' ? 1 : 2,
    code: 7,
    source: 'fake',
    message: word + ' is not good',
  }))
const publish = (uri) => {
  if (!pull && texts.has(uri))
    send({
      method: 'textDocument/publishDiagnostics',
      params: { uri, ...(versions && { version: texts.get(uri).version }), diagnostics: problems(uri) },
    })
}
const symbols = (uri) => find(textOf(uri), /def (\w+)/g)
const changed = (uri) => {
  if (/CRASH/.test(textOf(uri))) {
    process.stderr.write('warming up\nout of ideas\n')
    process.exit(3)
  }
  publish(uri)
}
const answers = {
  initialize: () => ({
    capabilities: {
      textDocumentSync: 1,
      hoverProvider: true,
      definitionProvider: hasSymbols,
      referencesProvider: hasSymbols,
      renameProvider: hasSymbols,
      workspace: { fileOperations: { willRename: { filters: [{ pattern: { glob: '**/*.ts' } }] } } },
      documentFormattingProvider: true,
      documentSymbolProvider: hasSymbols,
      workspaceSymbolProvider: hasSymbols,
      codeActionProvider: true,
      completionProvider: { triggerCharacters: ['.', '#'], resolveProvider: true },
      signatureHelpProvider: { triggerCharacters: ['(', ','] },
      ...(pull && { diagnosticProvider: { identifier: 'fake' } }),
    },
  }),
  shutdown: () => null,
  'textDocument/diagnostic': ({ textDocument }) => ({ kind: 'full', items: problems(textDocument.uri) }),
  'textDocument/hover': (params) =>
    wordAt(params)
      ? {
          contents: {
            kind: 'markdown',
            value:
              '```typescript\nconst ' +
              wordAt(params) +
              ': string\n```\nSays **' +
              wordAt(params) +
              '**. <img src=x onerror=alert(1)>',
          },
        }
      : null,
  'textDocument/definition': (params) =>
    // In a file next to the project's folder.
    (wordAt(params) === 'far' ? [pathToFileURL(join(root, '..', 'far.ts')).href] : all()).flatMap((uri) =>
      symbols(uri)
        .filter(({ word }) => word === wordAt(params))
        .map(({ range }) => ({ uri, range })),
    ),
  'textDocument/references': (params) =>
    every(wordAt(params)).flatMap(([uri, ranges]) => ranges.map((range) => ({ uri, range }))),
  'textDocument/rename': (params) => ({
    changes: Object.fromEntries(
      every(wordAt(params)).map(([uri, ranges]) => [uri, ranges.map((range) => ({ range, newText: params.newName }))]),
    ),
  }),
  // An import is only `./name`.
  'workspace/willRenameFiles': ({ files: [{ newUri, oldUri }] }) => {
    const nameOf = (uri) => uri.split('/').at(-1).replace('.ts', '')
    const changes = all().map((uri) => [
      uri,
      find(textOf(uri), /\.\/(\w+)/g)
        .filter(({ word }) => word === nameOf(oldUri))
        .map(({ range }) => ({ range, newText: nameOf(newUri) })),
    ])
    return { changes: Object.fromEntries(changes) }
  },
  'textDocument/formatting': ({ textDocument }) =>
    formats ? find(textOf(textDocument.uri), / +$/g).map(({ range }) => ({ range, newText: '' })) : null,
  'textDocument/documentSymbol': ({ textDocument }) =>
    symbols(textDocument.uri).map(({ range, word }) => ({ name: word, kind: 12, range, selectionRange: range })),
  'workspace/symbol': ({ query }) =>
    all().flatMap((uri) =>
      symbols(uri)
        .filter(({ word }) => word.includes(query))
        .map(({ range, word }) => ({ name: word, kind: 12, location: { uri, range } })),
    ),
  // As TypeScript does, without saying that the `#` or `aria-` before the cursor is a part of it.
  'textDocument/completion': ({ position, textDocument }) => {
    const before = textOf(textDocument.uri).split('\n')[position.line].slice(0, position.character)
    const [cut] = /(#|aria-)(?=\w*$)/.exec(before) ?? []
    const known = [
      { label: 'priceOf', kind: 3, detail: '(cents: number) => string', sortText: '1' },
      { label: 'priceList', kind: 6, sortText: '2', data: 1 },
    ]
    return {
      isIncomplete: false,
      items: cut ? [{ label: { '#': '#secret', 'aria-': 'aria-label' }[cut], kind: 5 }] : known,
    }
  },
  'completionItem/resolve': (item) => ({
    ...item,
    documentation: { kind: 'markdown', value: 'About **' + item.label + '**' },
    ...(item.data && {
      additionalTextEdits: [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import priceList\n' },
      ],
    }),
  }),
  'textDocument/signatureHelp': (params) => {
    const before = textOf(params.textDocument.uri).split('\n')[params.position.line].slice(0, params.position.character)
    const open = /\w+\(([^()]*)$/.exec(before)
    return (
      open && {
        signatures: [
          {
            label: 'priceOf(cents: number, currency: string)',
            documentation: 'As the shop shows it.',
            parameters: [{ label: 'cents: number' }, { label: 'currency: string' }],
          },
        ],
        activeSignature: 0,
        activeParameter: open[1].split(',').length - 1,
      }
    )
  },
  'textDocument/codeAction': ({ context, textDocument }) =>
    context.diagnostics.map(({ range }) => ({
      title: 'Make it GOOD',
      kind: 'quickfix',
      edit: { changes: { [textDocument.uri]: [{ range, newText: 'GOOD' }] } },
    })),
}
const notifications = {
  initialized: () =>
    send({
      id: 'watch',
      method: 'client/registerCapability',
      params: {
        registrations: [
          {
            id: 'w',
            method: 'workspace/didChangeWatchedFiles',
            registerOptions: { watchers: [{ globPattern: root + '/**/*.ts' }] },
          },
        ],
      },
    }),
  exit: () => process.exit(0),
  'textDocument/didOpen': ({ textDocument }) => {
    texts.set(textDocument.uri, textDocument)
    changed(textDocument.uri)
  },
  'textDocument/didChange': ({ contentChanges, textDocument }) => {
    texts.set(textDocument.uri, { version: textDocument.version, text: contentChanges[0].text })
    changed(textDocument.uri)
  },
  'textDocument/didClose': ({ textDocument }) => texts.delete(textDocument.uri),
}
const HELD = 'references|willRename|workspace/symbol'
let buffer = Buffer.alloc(0)
process.stdin.on('data', (piece) => {
  buffer = Buffer.concat([buffer, piece])
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n')
    const length = Number(/\d+/.exec(buffer.subarray(0, Math.max(0, end))))
    if (end < 0 || buffer.length < end + 4 + length) return
    const { id, method, params } = JSON.parse(buffer.subarray(end + 4, end + 4 + length))
    buffer = buffer.subarray(end + 4 + length)
    if (method) appendFileSync(log, JSON.stringify({ pid: process.pid, method, params }) + '\n')
    const answer = () => {
      const held = existsSync(`${log}.hold`) && (readFileSync(`${log}.hold`, 'utf8') || HELD)
      if (held && new RegExp(held).test(method)) return setTimeout(answer, 20)
      send(
        answers[method]
          ? { id, result: answers[method](params) }
          : { id, error: { code: -32601, message: 'No ' + method } },
      )
    }
    if (method && id !== undefined) answer()
    else notifications[method]?.(params)
  }
})
process.stdin.on('end', () => process.exit(0))
