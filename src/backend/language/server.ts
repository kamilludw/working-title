import { type SpawnOptionsWithoutStdio, spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { Semaphore } from 'effect'
import type { ServerState } from '../../shared/rpc/language.ts'
import { signalGroup } from '../AgentProcesses.ts'
import type { Env } from '../LoginEnv.ts'
import { connect, type Request } from './connection.ts'
import type { FoundServer } from './known.ts'
import { type Diagnosed, pathOf, readGlob, readPublished, readReport, uriOf } from './protocol.ts'
import { globToRegExp } from './watched.ts'

/** A text as the user has it, saved or not. */
export interface OpenText {
  /** Relative, links followed. */
  readonly file: string
  readonly language: string
  readonly version: number
  readonly text: string
}
export interface FileEvent {
  readonly file: string
  readonly kind: 'created' | 'changed' | 'deleted'
}
interface Problems {
  readonly version: number
  readonly items: ReadonlyArray<Diagnosed>
}
interface Held {
  readonly text: OpenText
  /** What the server said by itself, and what it answered. A server may do both, about different things. */
  readonly pushed: Problems | null
  readonly pulled: Problems | null
}

export interface LanguageServer {
  readonly name: string
  /** It only knows the packages of files that are open. */
  readonly partial: boolean
  /** It formats in a style that no project chose. */
  readonly ownStyle: boolean
  /** Whether the project wants this file as it formats it. */
  readonly isChosen: (path: string) => Promise<boolean>
  readonly state: () => ServerState
  /** Once it has started, or failed to. */
  readonly settled: Promise<void>
  readonly supports: (method: string) => boolean
  /** The options that go with a method, such as the characters that trigger it. */
  readonly optionsOf: (method: string) => Readonly<Record<string, unknown>>
  /** Whether it may have something to change when this file moves, or, for null, a folder. */
  readonly followsMove: (file: string | null) => boolean
  readonly request: (method: string, params: unknown) => Promise<unknown>
  /** Opens a text, or tells what it is now. */
  readonly sync: (text: OpenText) => void
  readonly close: (file: string) => void
  /**
   * Opens files as they are on disk, so that it loads their packages, until the returned function is called. Only
   * with `turn`: the next visit would lose what this one closes.
   */
  readonly visit: (texts: ReadonlyArray<Omit<OpenText, 'version'>>) => () => void
  readonly turn: Semaphore.Semaphore
  readonly problems: (file: string) => ReadonlyArray<Problems>
  readonly filesChanged: (events: ReadonlyArray<FileEvent>) => void
  /** Politely first, then for certain. */
  readonly stop: () => Promise<void>
}

const START_TIMEOUT = 60_000
const ANSWER_TIMEOUT = 30_000
/** How long a server may take to say goodbye, in milliseconds. The app waits for it when it quits. */
const GOODBYE = 500
/**
 * Many servers don't say which text their problems belong to. Right after a change they may still be about the one
 * before it, so wait this long for better ones.
 */
const UNSURE = 200

/** What the server has to have said it can do, for each request. */
const CAPABILITIES: Readonly<Record<string, string>> = {
  'textDocument/diagnostic': 'diagnosticProvider',
  'textDocument/hover': 'hoverProvider',
  'textDocument/completion': 'completionProvider',
  'textDocument/signatureHelp': 'signatureHelpProvider',
  'textDocument/definition': 'definitionProvider',
  'textDocument/references': 'referencesProvider',
  'textDocument/documentSymbol': 'documentSymbolProvider',
  'textDocument/formatting': 'documentFormattingProvider',
  'textDocument/rename': 'renameProvider',
  'textDocument/codeAction': 'codeActionProvider',
  'workspace/symbol': 'workspaceSymbolProvider',
}
const MARKUP = ['markdown', 'plaintext']
const DYNAMIC = { dynamicRegistration: true }
/** What this app can do. Positions are in UTF-16, which every server has to support. */
const CLIENT = {
  general: { positionEncodings: ['utf-16'] },
  window: { workDoneProgress: false },
  workspace: {
    configuration: true,
    workspaceFolders: true,
    didChangeConfiguration: DYNAMIC,
    didChangeWatchedFiles: { ...DYNAMIC, relativePatternSupport: true },
    workspaceEdit: { documentChanges: true },
    symbol: DYNAMIC,
    fileOperations: { willRename: true },
    diagnostics: { refreshSupport: true },
  },
  textDocument: {
    synchronization: { ...DYNAMIC, didSave: true },
    publishDiagnostics: { versionSupport: true, tagSupport: { valueSet: [1] } },
    diagnostic: { ...DYNAMIC, tagSupport: { valueSet: [1] } },
    hover: { ...DYNAMIC, contentFormat: MARKUP },
    completion: {
      ...DYNAMIC,
      contextSupport: true,
      completionItem: {
        documentationFormat: MARKUP,
        labelDetailsSupport: true,
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
      },
    },
    signatureHelp: {
      ...DYNAMIC,
      signatureInformation: {
        documentationFormat: MARKUP,
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
    },
    definition: { ...DYNAMIC, linkSupport: true },
    references: DYNAMIC,
    documentSymbol: { ...DYNAMIC, hierarchicalDocumentSymbolSupport: true },
    formatting: DYNAMIC,
    rename: DYNAMIC,
    codeAction: {
      ...DYNAMIC,
      codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } },
      dataSupport: true,
      isPreferredSupport: true,
      resolveSupport: { properties: ['edit'] },
    },
  },
}

type Json = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null
const objectsIn = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])

/** Node throws for some reasons, such as a program for another processor, and tells about others later. */
const run = (file: string, args: ReadonlyArray<string>, options: SpawnOptionsWithoutStdio) => {
  try {
    return spawn(file, args, options)
  } catch {
    // So that it ends as any other that fails.
    const why = `This Mac can’t run ${file}. Install it again?`
    return spawn('/bin/sh', ['-c', 'echo "$0" >&2; exit 126', why], options)
  }
}

/**
 * Starts a server for a folder. `onNews` is called when its state or what it knows of an open file is different. It reads
 * the folder only once that `isWatched`, or it would never hear of a file that comes in between.
 */
export const startServer = (
  {
    args,
    file,
    isChosen = async () => true,
    name,
    options,
    ownStyle = false,
    partial = false,
    settings,
    env: extra,
  }: FoundServer,
  root: string,
  env: Env,
  isWatched: Promise<void>,
  onNews: () => void,
): LanguageServer => {
  // In a group of its own, as a script such as npm's starts the real one.
  const child = run(file, args, { cwd: root, env: { ...env, ...extra }, detached: true })
  const held = new Map<string, Held>()
  /** Open only for a visit. */
  const visited = new Set<string>()
  const pulls = new Map<string, Request>()
  const unsure = new Map<string, NodeJS.Timeout>()
  /** By id, what the server asked for after it had started. */
  const registered = new Map<string, { readonly method: string; readonly options: Json }>()
  let capabilities: Json = {}
  let state: ServerState = { _tag: 'Starting' }
  let stopping: Promise<void> | null = null
  let lastError = ''
  const ended = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  })
  const isRunning = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null
  child.on('exit', () => {
    // What it leaves behind, which may hold on to its output. Not later: its number can be somebody else's then.
    if (child.pid !== undefined) signalGroup(child.pid, 'SIGKILL')
  })

  const become = (next: ServerState) => {
    state = next
    onNews()
  }
  const fail = (why: string) => {
    connection.end(why)
    if (state._tag === 'Failed' || stopping) return
    become({ _tag: 'Failed', why })
  }

  const note = (file: string, problems: Partial<Pick<Held, 'pushed' | 'pulled'>>) => {
    const document = held.get(file)
    if (!document) return
    held.set(file, { ...document, ...problems })
    onNews()
  }
  const published = (params: unknown) => {
    const news = readPublished(params)
    const file = news && pathOf(root, news.uri)
    const document = file === null ? undefined : held.get(file)
    if (!news || file === null || !document) return
    clearTimeout(unsure.get(file))
    if (news.version !== null) return note(file, { pushed: { version: news.version, items: news.items } })
    const pushed = { version: document.text.version, items: news.items }
    unsure.set(
      file,
      setTimeout(() => note(file, { pushed }), UNSURE),
    )
  }

  const optionsOf = (method: string): Json => {
    const own = capabilities[CAPABILITIES[method] ?? '']
    const later = [...registered.values()].findLast((one) => one.method === method)?.options
    return later ?? (isObject(own) ? own : {})
  }
  const supports = (method: string) =>
    Boolean(capabilities[CAPABILITIES[method] ?? '']) || [...registered.values()].some((one) => one.method === method)

  const pull = (file: string) => {
    const document = held.get(file)
    if (!document || !supports('textDocument/diagnostic')) return
    pulls.get(file)?.cancel('No longer needed.')
    const { version } = document.text
    const request = connection.request('textDocument/diagnostic', {
      textDocument: { uri: uriOf(`${root}/${file}`) },
      ...(typeof optionsOf('textDocument/diagnostic').identifier === 'string' && {
        identifier: optionsOf('textDocument/diagnostic').identifier,
      }),
    })
    pulls.set(file, request)
    request.answer
      .then(
        (answer) => note(file, { pulled: { version, items: readReport(answer) } }),
        // Cancelled for a newer text, or it failed. What is shown stays with the text it was about.
        () => {},
      )
      .finally(() => pulls.get(file) === request && pulls.delete(file))
  }
  const pullAll = () => {
    for (const file of held.keys()) pull(file)
  }

  /** The files whose changes the server wants to hear of. */
  const watchers = () =>
    [...registered.values()]
      .filter(({ method }) => method === 'workspace/didChangeWatchedFiles')
      .flatMap(({ options }) => objectsIn(options.watchers))
      .map(({ globPattern }) => {
        const glob = readGlob(globPattern)
        // The folder's own name may have characters that mean something in a pattern.
        return globToRegExp(glob.startsWith(`${root}/`) ? glob.slice(root.length + 1) : glob)
      })
  let watched: ReadonlyArray<RegExp> = []

  const connection = connect(child.stdout, child.stdin, {
    notification: (method, params) => {
      if (method === 'textDocument/publishDiagnostics') published(params)
    },
    request: (method, params) => {
      const asked = isObject(params) ? params : {}
      switch (method) {
        case 'workspace/configuration':
          return objectsIn(asked.items).map(({ section }) => settings?.[String(section)] ?? null)
        case 'workspace/workspaceFolders':
          return [{ uri: uriOf(root), name }]
        case 'client/registerCapability':
          for (const { id, method, registerOptions } of objectsIn(asked.registrations))
            registered.set(String(id), {
              method: String(method),
              options: isObject(registerOptions) ? registerOptions : {},
            })
          watched = watchers()
          if (objectsIn(asked.registrations).some((one) => one.method === 'textDocument/diagnostic')) pullAll()
          onNews()
          return null
        case 'client/unregisterCapability':
          // The protocol has this typing mistake.
          for (const { id } of objectsIn(asked.unregisterations)) registered.delete(String(id))
          watched = watchers()
          return null
        case 'workspace/diagnostic/refresh':
          pullAll()
          return null
        case 'window/workDoneProgress/create':
        case 'window/showMessageRequest':
          return null
        case 'workspace/applyEdit':
          return { applied: false }
        default:
          return undefined
      }
    },
    broken: (why) => {
      fail(why)
      void stop()
    },
  })

  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    lastError =
      text
        .split('\n')
        .map((line) => line.trim())
        .findLast(Boolean) ?? lastError
  })
  child.on('error', (error) => fail(error.message))
  // Not `exit`: what it said last may come after that.
  child.on('close', (code, signal) => fail(lastError || (signal ? `Ended by ${signal}.` : `Ended with code ${code}.`)))

  const tellOpen = ({ file, language, text, version }: OpenText) =>
    connection.notify('textDocument/didOpen', {
      textDocument: { uri: uriOf(`${root}/${file}`), languageId: language, version, text },
    })
  const tellClosed = (file: string) =>
    connection.notify('textDocument/didClose', { textDocument: { uri: uriOf(`${root}/${file}`) } })
  const open = (text: OpenText) => {
    if (visited.delete(text.file)) tellClosed(text.file)
    tellOpen(text)
    pull(text.file)
  }

  const start = async () => {
    await isWatched
    const uri = uriOf(root)
    const request = connection.request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'Hearthside' },
      rootPath: root,
      rootUri: uri,
      workspaceFolders: [{ uri, name }],
      capabilities: CLIENT,
      initializationOptions: options ?? null,
    })
    const timer = setTimeout(() => {
      fail('It didn’t start in time.')
      void stop()
    }, START_TIMEOUT)
    try {
      const answer = await request.answer
      if (isObject(answer) && isObject(answer.capabilities)) capabilities = answer.capabilities
      connection.notify('initialized', {})
      for (const { text } of held.values()) open(text)
      become({ _tag: 'Ready' })
    } catch (error) {
      // When it ended, what it said on the way is the better reason, and comes with that.
      await Promise.race([ended, sleep(GOODBYE)])
      fail((error as Error).message)
    } finally {
      clearTimeout(timer)
    }
  }

  const within = <A>(work: Promise<A>, time: number) => Promise.race([work, sleep(time)])
  const end = async () => {
    for (const timer of unsure.values()) clearTimeout(timer)
    if (isRunning() && state._tag === 'Ready') {
      await within(
        connection.request('shutdown', undefined).answer.catch(() => {}),
        GOODBYE,
      )
      connection.notify('exit', undefined)
      await within(ended, GOODBYE)
    }
    connection.end('Stopped.')
    child.stdin.destroy()
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (child.pid === undefined || !isRunning()) return
      signalGroup(child.pid, signal)
      await within(ended, GOODBYE)
    }
  }
  const stop = () => {
    stopping ??= end()
    return stopping
  }

  const settled = start()
  return {
    name,
    partial,
    ownStyle,
    isChosen: (path) => isChosen(root, path, file),
    state: () => state,
    settled,
    supports,
    optionsOf,
    followsMove: (file) => {
      const [operations] = objectsIn([capabilities.workspace]).map(({ fileOperations }) => fileOperations)
      const [willRename] = objectsIn([operations]).map(({ willRename }) => willRename)
      const [filters] = objectsIn([willRename]).map(({ filters }) => objectsIn(filters))
      if (state._tag !== 'Ready' || !filters) return false
      // TypeScript only names files, but answers for folders too.
      const globs = filters.flatMap(({ pattern }) => objectsIn([pattern])).map(({ glob }) => String(glob))
      return file === null || globs.some((glob) => globToRegExp(glob).test(file))
    },
    request: async (method, params) => {
      const request = connection.request(method, params)
      const timer = setTimeout(request.cancel, ANSWER_TIMEOUT, `${name} took too long.`)
      return request.answer.finally(() => clearTimeout(timer))
    },
    sync: (text) => {
      const before = held.get(text.file)
      if (before?.text.version === text.version) return
      held.set(text.file, { pushed: before?.pushed ?? null, pulled: before?.pulled ?? null, text })
      if (state._tag !== 'Ready') return
      if (!before) return open(text)
      connection.notify('textDocument/didChange', {
        textDocument: { uri: uriOf(`${root}/${text.file}`), version: text.version },
        contentChanges: [{ text: text.text }],
      })
      // Other files may use this one.
      pullAll()
    },
    close: (file) => {
      if (!held.delete(file)) return
      pulls.get(file)?.cancel('No longer needed.')
      clearTimeout(unsure.get(file))
      if (state._tag === 'Ready') tellClosed(file)
    },
    visit: (texts) => {
      for (const text of texts) {
        if (state._tag !== 'Ready' || held.has(text.file)) continue
        visited.add(text.file)
        tellOpen({ ...text, version: 0 })
      }
      return () => {
        for (const file of visited) tellClosed(file)
        visited.clear()
      }
    },
    turn: Semaphore.makeUnsafe(1),
    problems: (file) => {
      // Nobody would take them back.
      if (state._tag === 'Failed') return []
      const document = held.get(file)
      return [document?.pushed, document?.pulled].filter((problems) => problems !== null && problems !== undefined)
    },
    filesChanged: (events) => {
      if (state._tag !== 'Ready') return
      const matter = events.filter(({ file }) =>
        watched.some((pattern) => pattern.test(file) || pattern.test(`${root}/${file}`)),
      )
      if (matter.length > 0)
        connection.notify('workspace/didChangeWatchedFiles', {
          changes: matter.map(({ file, kind }) => ({
            uri: uriOf(`${root}/${file}`),
            type: { created: 1, changed: 2, deleted: 3 }[kind],
          })),
        })
      for (const { file, kind } of events)
        if (kind !== 'deleted' && held.has(file))
          connection.notify('textDocument/didSave', { textDocument: { uri: uriOf(`${root}/${file}`) } })
      if (matter.length > 0) pullAll()
    },
    stop,
  }
}
