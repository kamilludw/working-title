import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Effect, Fiber, FiberSet, Queue, Schedule, Stream } from 'effect'
import type { Place } from '../../shared/domain.ts'
import { applyChanges, changedLines, linesWith, partsAt, toChanges } from '../../shared/edits.ts'
import { isPackage } from '../../shared/paths.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { LeftOut, SearchMatch } from '../../shared/rpc/files.ts'
import type {
  Applied,
  Completions,
  Definition,
  DocumentState,
  FileEdits,
  Position,
  Range,
} from '../../shared/rpc/language.ts'
import type { Exec } from '../Exec.ts'
import { readContent, rejected, saveText } from '../files/files.ts'
import { toChange, toWrite } from '../files/paths.ts'
import { Watcher } from '../files/Watcher.ts'
import { type Env, LoginEnv } from '../LoginEnv.ts'
import { Threads } from '../Threads.ts'
import { headStamp } from '../worktrees/head.ts'
import { isStrange } from '../worktrees/repo.ts'
import { bestOf } from './completions.ts'
import { type FoundServer, familyOf, findServers, languageOf } from './known.ts'
import { prettied } from './prettier.ts'
import * as protocol from './protocol.ts'
import { type FileEvent, type LanguageServer, startServer } from './server.ts'
import {
  filesImporting,
  filesNaming,
  filesWithPart,
  goFilesNaming,
  hasPackages,
  isExportedAs,
  isGoPrivate,
  isLocal,
  nameAt,
  spread,
} from './uses.ts'

/** They can take gigabytes each. More only run while all of them have open files. */
const MAX_RUNNING = 4
/** How long one stays without an open file, in milliseconds. */
const IDLE = 5 * 60_000
const MAX_REFERENCES = 2_000
const MAX_FIXES = 20
const MAX_SYMBOLS = 200
/** How many files are opened to look for a symbol, which happens again as you type. */
const MAX_SEARCHED = 30
/** In how many files' folders to look for a server. */
const MAX_TRIED = 5
/** How long a move may wait for what has to change with it. */
const MOVE_TIMEOUT = '20 seconds'
/** The window saves without it by then, in milliseconds. */
const ON_SAVE = 1_500
/** How long a server may take to hear of a change on disk, in milliseconds. */
const NEWS_DELAY = 300
/** How often to look whether another branch is checked out. */
const LOOK = '2 seconds'

interface Running {
  readonly key: string
  readonly root: string
  readonly server: LanguageServer
  readonly stop: () => void
  users: number
  lastUsed: number
  idle: NodeJS.Timeout | null
}
interface Document {
  readonly root: string
  readonly file: string
  readonly language: string
  readonly listeners: Set<() => void>
  servers: ReadonlyArray<Running>
  /** Whether its servers have been looked for. */
  isKnown: boolean
  version: number
  text: string | null
  /** The list that was asked for last. */
  completions: { readonly id: number; readonly items: ReadonlyArray<{ server: LanguageServer; raw: unknown }> }
}

type At = { readonly place: Place; readonly path: string }
type Where = At & { readonly position: Position }

const uriIn = (root: string, file: string) => protocol.uriOf(join(root, file))
/** Not data, which can hold secrets: a text can be written so that a server names any file. */
const isCode = (path: string) => ![null, 'json', 'jsonc', 'terraform-vars'].includes(languageOf(path))
/** Those of the project's own code. */
const ownSymbols = (root: string, answer: unknown) =>
  protocol
    .readSymbols(root, '', answer)
    .filter(({ location }) => !isAbsolute(location.path) && !isPackage(location.path))
const overlaps = (a: Range, b: Range) => {
  const isBefore = (one: Position, other: Position) =>
    one.line < other.line || (one.line === other.line && one.character < other.character)
  return !isBefore(a.end, b.start) && !isBefore(b.end, a.start)
}

const eventFor = async (root: string, file: string): Promise<ReadonlyArray<FileEvent>> => {
  const info = await stat(join(root, file)).catch(() => null)
  if (info === null) return [{ file, kind: 'deleted' }]
  // Tools often write a new file in place of the old one, so say both: which it was can't be told.
  const isNew = Date.now() - info.birthtimeMs < 5_000
  return isNew
    ? [
        { file, kind: 'created' },
        { file, kind: 'changed' },
      ]
    : [{ file, kind: 'changed' }]
}

const tryTo = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof Rejected ? error : new Rejected({ message: (error as Error).message })),
  })

/** Writes all files, or none when one can't be changed as it should. With `skips`, all but those, and says why. */
export const applyEdits = async (root: string, files: ReadonlyArray<FileEdits>, askedAt: number, skips = false) => {
  const plan = async ({ edits, path }: FileEdits) => {
    const file = await toWrite(root, path)
    const { mtimeMs } = await stat(file)
    await access(file, constants.W_OK)
    const content = await readContent(root, path)
    if ('why' in content) throw new Rejected({ message: `${path}: ${content.why}` })
    const changes = content._tag === 'Text' ? toChanges(content.text, edits) : null
    if (content._tag !== 'Text' || !changes || mtimeMs > askedAt - NEWS_DELAY)
      throw new Rejected({
        message: `${path} has just changed, so ${skips ? 'it was left as it is.' : 'nothing was done. Try again.'}`,
      })
    return { path, content, text: applyChanges(content.text, changes), changes }
  }
  const write = async ({ changes, content, path, text }: Awaited<ReturnType<typeof plan>>): Promise<Applied> => {
    const result = await saveText(root, path, text, content.version)
    if (result._tag !== 'Saved') throw new Rejected({ message: `${path} has just changed, so it was left as it is.` })
    const olds = changes.map(({ from, to }) => content.text.slice(from, to))
    return { path, version: result.version, changes, olds, lines: changedLines(path, text, changes) }
  }
  const refused: Array<LeftOut[number]> = []
  const skip = (path: string) => (error: unknown) => {
    const why = rejected(path)(error)
    if (!skips) throw why
    refused.push({ path, why: why.message })
    return []
  }
  const planned = await Promise.all(files.map((file) => plan(file).then((one) => [one], skip(file.path))))
  const written: Array<{ readonly applied: Applied; readonly old: string }> = []
  /** Gives the names of those that somebody else changed since, or that can't be written any more. */
  const putBack = async () => {
    const stuck: Array<string> = []
    for (const { applied, old } of written) {
      const result = await saveText(root, applied.path, old, applied.version).catch(() => null)
      if (result?._tag !== 'Saved') stuck.push(applied.path)
    }
    return stuck
  }
  for (const one of planned.flat())
    try {
      written.push({ applied: await write(one), old: one.content.text })
    } catch (error) {
      if (skips) {
        skip(one.path)(error)
        continue
      }
      const { message } = rejected(one.path)(error)
      const stuck = await putBack()
      const left = stuck.length > 0 ? ` Changed already, and not put back: ${stuck.join(', ')}.` : ''
      throw new Rejected({ message: message + left })
    }
  return { applied: written.map(({ applied }) => applied), refused }
}

/** Handles `LanguageRpc`. Servers start with the first file they are for, or a search for a symbol, and end with the scope at the latest. */
export const languageHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const watcher = yield* Watcher
  const login = yield* LoginEnv
  const context = yield* Effect.context<Exec | LoginEnv>()
  const running = new Map<string, Running>()
  const documents = new Map<string, Document & { users: number }>()
  const stopping = new Set<Promise<void>>()
  /**
   * Whose code each folder had, and its `headStamp` then. No stamp when git has to be asked again: it couldn't say, or a
   * fetch can make a stranger's commit without a branch one of the project's.
   */
  const whose = new Map<string, { readonly stamp: string | null; readonly isStrange: boolean }>()
  let nextList = 1

  const stop = (one: Running) => {
    if (running.get(one.key) === one) running.delete(one.key)
    if (one.idle) clearTimeout(one.idle)
    one.stop()
    const ending = one.server.stop().finally(() => stopping.delete(ending))
    stopping.add(ending)
  }
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      for (const one of [...running.values()]) stop(one)
      return Promise.all(stopping)
    }),
  )
  // Ends before the servers do, so that nothing starts another one then.
  const run = yield* FiberSet.makeRuntime<never, void, never>()

  const tell = (one: Running) => {
    for (const { listeners, servers } of documents.values())
      if (servers.includes(one)) for (const listener of listeners) listener()
  }
  /** Ends those that were without a file for longest, until there is room for one more. */
  const makeRoom = () => {
    const free = [...running.values()].filter(({ users }) => users === 0).sort((a, b) => a.lastUsed - b.lastUsed)
    for (const one of free) if (running.size >= MAX_RUNNING) stop(one)
  }
  const hold = (one: Running) => {
    one.users++
    if (one.idle) clearTimeout(one.idle)
    one.idle = null
    return one
  }
  const keyOf = (root: string, program: string) => `${root}\0${program}`
  /** Kept until it is released. */
  const obtain = (found: FoundServer, root: string, env: Env) => {
    const key = keyOf(root, found.file)
    const known = running.get(key)
    if (known) return hold(known)
    makeRoom()
    const watched = Promise.withResolvers<void>()
    const server = startServer(found, root, env, watched.promise, () => tell(one))
    const following = run(
      Effect.scoped(
        Effect.flatMap(
          Effect.ensuring(watcher.changes(root), Effect.sync(watched.resolve)),
          Stream.runForEach((paths) =>
            Effect.andThen(
              look(root),
              Effect.promise(async () => {
                // A stranger's code has come.
                if (running.get(key) !== one) return
                const files = [...new Set(paths)].filter((path) => path !== '' && !path.split(sep).includes('.git'))
                const events = await Promise.all(files.map((file) => eventFor(root, file)))
                if (files.length > 0) server.filesChanged(events.flat())
              }),
            ),
          ),
        ),
      ),
    )
    const one: Running = {
      key,
      root,
      server,
      stop: () => Effect.runFork(Fiber.interrupt(following)),
      users: 1,
      lastUsed: Date.now(),
      idle: null,
    }
    running.set(key, one)
    return one
  }
  const release = (one: Running) => {
    one.users--
    one.lastUsed = Date.now()
    if (one.users > 0 || running.get(one.key) !== one) return
    // The next file gives it another chance.
    if (one.server.state()._tag === 'Failed') return stop(one)
    one.idle = setTimeout(stop, IDLE, one)
  }

  const rootOf = (place: Place) => Effect.flatMap(threads.folderOf(place), (folder) => tryTo(() => realpath(folder)))
  /** Links followed: a server knows a file by one name only. */
  const fileOf = (root: string, path: string) => tryTo(async () => relative(root, await toWrite(root, path)))

  const textOf = ({ file, language, text, version }: Document) =>
    text === null ? null : { file, language, version, text }
  /** Finds out whose code a folder has. Its servers end once that is a stranger's, and start when it is gone. */
  const judge = Effect.fnUntraced(function* (root: string) {
    const stamp = yield* Effect.promise(() => headStamp(root))
    const now = yield* isStrange(root).pipe(
      Effect.map((isStrange) => ({ stamp: isStrange ? null : stamp, isStrange })),
      Effect.orElseSucceed(() => ({ stamp: null, isStrange: whose.get(root)?.isStrange ?? true })),
    )
    const before = whose.get(root)?.isStrange
    whose.set(root, now)
    if (now.isStrange === before) return
    const open = [...documents.values()].filter((document) => document.root === root)
    if (!now.isStrange) {
      // Before the first answer, each does that itself.
      if (before) for (const document of open) run(attach(document))
      return
    }
    for (const document of open) {
      document.servers = []
      for (const listener of document.listeners) listener()
    }
    for (const one of [...running.values()]) if (one.root === root) stop(one)
  }, Effect.provideContext(context))
  const look = (root: string) =>
    Effect.flatMap(
      Effect.promise(() => headStamp(root)),
      (stamp) => (whose.get(root)?.stamp === stamp ? Effect.void : judge(root)),
    )
  const attach: (document: Document) => Effect.Effect<void> = Effect.fnUntraced(function* (document) {
    const { file, root } = document
    yield* judge(root)
    const mayRun = () => whose.get(root)?.isStrange === false
    // Also the user's own ones can run a project's code: its build scripts, or its copy of TypeScript.
    const found = mayRun() ? yield* findServers(root, file, (program) => running.has(keyOf(root, program))) : []
    const env = yield* login
    // Nobody may be left who wants them.
    if (documents.get(join(root, file)) !== document) return
    // The branch can have changed meanwhile, also there and back.
    if (mayRun() && document.servers.length === 0) document.servers = found.map((server) => obtain(server, root, env))
    const text = textOf(document)
    if (text) for (const { server } of document.servers) server.sync(text)
    document.isKnown = true
    for (const listener of document.listeners) listener()
  }, Effect.provideContext(context))
  run(
    Effect.suspend(() => {
      const roots = new Set([...documents.values(), ...running.values()].map(({ root }) => root))
      return Effect.forEach(roots, look, { concurrency: 'unbounded', discard: true })
    }).pipe(Effect.repeat(Schedule.spaced(LOOK)), Effect.asVoid),
  )
  const open = (root: string, file: string, language: string) => {
    const key = join(root, file)
    const known = documents.get(key)
    if (known) {
      known.users++
      return known
    }
    const document = {
      ...{ root, file, language, listeners: new Set<() => void>(), version: 0, text: null, users: 1 },
      ...{ servers: [], isKnown: false },
      completions: { id: 0, items: [] },
    }
    documents.set(key, document)
    run(attach(document))
    return document
  }
  const close = (document: Document & { users: number }) => {
    document.users--
    const key = join(document.root, document.file)
    if (document.users > 0) return
    if (documents.get(key) === document) documents.delete(key)
    for (const one of document.servers) {
      one.server.close(document.file)
      release(one)
    }
  }

  const stateOf = ({ file, root, servers }: Document): DocumentState => {
    const triggersOf = (method: string) =>
      servers
        .flatMap(({ server }) => server.optionsOf(method).triggerCharacters)
        .flat()
        .join('')
    return {
      servers: whose.get(root)?.isStrange
        ? null
        : servers.map(({ server }) => ({ name: server.name, state: server.state() })),
      triggers: {
        completion: triggersOf('textDocument/completion'),
        signature: triggersOf('textDocument/signatureHelp'),
      },
      problems: servers.flatMap(({ server }) =>
        server.problems(file).map(({ items, version }) => ({ version, items: items.map(({ problem }) => problem) })),
      ),
    }
  }

  const documentAt = Effect.fnUntraced(function* ({ path, place }: At) {
    const root = yield* rootOf(place)
    const document = documents.get(join(root, yield* fileOf(root, path)))
    if (!document || document.text === null)
      return yield* new Rejected({ message: `${path} is not open, so nothing is known about it.` })
    return document
  })
  /** Those that can do this. One that takes long to start doesn't hold up the others. */
  const ableTo = async (
    document: Document,
    method: string,
    pick: (able: ReadonlyArray<LanguageServer>) => ReadonlyArray<LanguageServer> = (able) => able,
  ) => {
    const servers = document.servers.map(({ server }) => server)
    const ableNow = () => pick(servers.filter((server) => server.supports(method)))
    if (ableNow().length === 0) await Promise.all(servers.map(({ settled }) => settled))
    return ableNow()
  }
  /** Fails when none can do what the user asks for. “Not found” would sound as if one had looked. */
  const mustBeAble = (document: Document, method: string, what: string) =>
    tryTo(async () => {
      const servers = document.servers.map(({ server }) => server)
      if (servers.length === 0 || (await ableTo(document, method)).length > 0) return
      const failed = servers.find((server) => server.state()._tag === 'Failed')
      if (failed) throw new Rejected({ message: `${failed.name} isn’t running.` })
      throw new Rejected({ message: `${servers.map(({ name }) => name).join(' and ')} can’t ${what}.` })
    })
  /** What the servers that can do this say. Fails only when none of them has an answer. */
  const ask = (
    document: Document,
    method: string,
    params: (server: LanguageServer) => object,
    pick?: Parameters<typeof ableTo>[2],
  ) =>
    tryTo(async () => {
      const able = await ableTo(document, method, pick)
      const answers = await Promise.allSettled(
        able.map(async (server) => ({ server, answer: await server.request(method, params(server)) })),
      )
      const given = answers.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []))
      const failed = answers.find((one) => one.status === 'rejected')
      if (given.length === 0 && failed) throw new Rejected({ message: (failed.reason as Error).message })
      return given
    })
  const place = ({ file, root }: Document, position: Position) => ({
    textDocument: { uri: uriIn(root, file) },
    position,
  })

  /** Null when it has none, or can't be read. */
  const textNow = async (root: string, file: string) => {
    const known = documents.get(join(root, file))?.text
    if (known != null) return known
    const content = await readContent(root, file).catch(() => null)
    return content && 'text' in content ? content.text : null
  }
  type Found = ReturnType<typeof protocol.readLocations>[number]
  /** The lines of these places, and whether something can be missing from them. */
  const linesAt = async (document: Document, places: ReadonlyArray<Found>) => {
    const byFile = Map.groupBy(places.slice(0, MAX_REFERENCES), ({ uri }) => protocol.pathOf(document.root, uri))
    const matches: Array<SearchMatch> = []
    let [complete, isExported] = [places.length <= MAX_REFERENCES, false]
    for (const [file, all] of byFile) {
      if (file === null || isAbsolute(file)) {
        if (file !== null && !isPackage(file)) complete = false
        continue
      }
      const text = await textNow(document.root, file)
      if (text === null) continue
      const ranges = all.map(({ range }) => range)
      matches.push(...linesWith(file, text, partsAt(text, ranges)))
      const lines = text.split('\n')
      isExported ||= !isPackage(file) && ranges.some(({ start }) => isExportedAs(lines, start))
    }
    return { matches, complete, isExported }
  }

  /**
   * `work` while the packages of `files` are loaded in a server that otherwise leaves them out without a word, and
   * whether that worked. Better half an answer that says so than none.
   */
  const withLoaded = Effect.fnUntraced(function* <A>(
    root: string,
    server: LanguageServer,
    files: ReadonlyArray<string>,
    work: Effect.Effect<A, Rejected>,
    max?: number,
  ) {
    const chosen = spread(files, max)
    const texts = yield* Effect.promise(() =>
      Promise.all(
        chosen.files.map(async (file) => {
          const [language, content] = [languageOf(file), await readContent(root, file).catch(() => null)]
          return language && content?._tag === 'Text' ? [{ file, language, text: content.text }] : []
        }),
      ),
    )
    yield* Effect.promise(() => server.settled)
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => server.visit(texts.flat())),
      () => work,
      (leave) => Effect.sync(leave),
    ).pipe(
      server.turn.withPermits(1),
      Effect.map((answer) => ({ answer, complete: !chosen.cut })),
      Effect.catch(() => Effect.map(work, (answer) => ({ answer, complete: false }))),
    )
  })
  /** Asks where a name is defined, and then `work` with all that may use it loaded. */
  const everywhere = Effect.fnUntraced(function* <A>(
    document: Document,
    position: Position,
    work: (definitions: ReadonlyArray<Found>) => Effect.Effect<A, Rejected>,
    pathsOf: (answer: A) => ReadonlyArray<string | null>,
  ) {
    const { root } = document
    const answers = yield* ask(document, 'textDocument/definition', () => place(document, position)).pipe(
      Effect.orElseSucceed(() => []),
    )
    const definitions = answers.flatMap(({ answer }) => protocol.readLocations(answer))
    const server = document.servers.find(({ server }) => server.partial)?.server
    const asked = work(definitions)
    if (!server) {
      const answer = yield* asked
      const text = document.text ?? ''
      if (document.language !== 'go' || isGoPrivate(text, position)) return { answer, complete: true }
      const [definedIn = document.file] = definitions.map(({ uri }) => protocol.pathOf(root, uri))
      const name = nameAt(text, position)
      // gopls only knows the module of the file, and those of a go.work, and doesn't say so.
      const others = yield* goFilesNaming(root, document.file, definedIn ?? document.file, name).pipe(
        Effect.provideContext(context),
        Effect.orElseSucceed(() => null),
      )
      const answered = new Set(pathsOf(answer))
      return { answer, complete: others?.every((path) => answered.has(path)) ?? false }
    }
    const defined = yield* Effect.promise(() =>
      Promise.all(
        definitions.map(async ({ range, uri }) => {
          const file = protocol.pathOf(root, uri)
          const text = file === null || isAbsolute(file) ? null : await textNow(root, file)
          return { name: nameAt(text ?? '', range.start), isLocal: text !== null && isLocal(text, range.start) }
        }),
      ),
    )
    const names = [nameAt(document.text ?? '', position), ...defined.map(({ name }) => name)].filter(Boolean)
    if (defined.length > 0 && defined.every(({ isLocal }) => isLocal)) return { answer: yield* asked, complete: true }
    // Such as the text `', '`: there is no word to look for.
    if (names.length === 0) return { answer: yield* asked, complete: false }
    const files = yield* filesNaming(root, [...new Set(names)]).pipe(
      Effect.provideContext(context),
      Effect.orElseSucceed(() => null),
    )
    if (files === null) return { answer: yield* asked, complete: false }
    const { answer, complete } = yield* withLoaded(root, server, files, asked)
    const known = new Set(files)
    // What git ignores is built from code that the server then doesn't connect with it.
    const isBuilt = (path: string) =>
      !isAbsolute(path) && !isPackage(path) && !known.has(path) && !documents.has(join(root, path))
    return { answer, complete: complete && !pathsOf(answer).some((path) => path !== null && isBuilt(path)) }
  })
  /** The project's symbols, asked while `files` are open. */
  const symbolsOf = Effect.fnUntraced(function* (
    root: string,
    server: LanguageServer,
    files: ReadonlyArray<string>,
    query: string,
  ) {
    const asked = tryTo(() => server.request('workspace/symbol', { query }))
    const { answer, complete } = yield* withLoaded(root, server, files, asked, MAX_SEARCHED)
    const symbols = ownSymbols(root, answer)
    return {
      symbols: symbols.slice(0, MAX_SYMBOLS),
      server: server.name,
      complete: complete && symbols.length <= MAX_SYMBOLS,
    }
  })
  const searchSymbols = Effect.fnUntraced(
    function* ({ place, query }: { readonly place: Place; readonly query: string }) {
      const root = yield* rootOf(place)
      yield* look(root)
      const mayRun = () => whose.get(root)?.isStrange === false
      if (!mayRun()) return null
      const files = yield* filesWithPart(root, query)
      if (files.length === 0) return { symbols: [], server: null, complete: true }
      const families = [...Map.groupBy(files, familyOf).values()].sort((a, b) => b.length - a.length)
      for (const family of families)
        for (const file of spread(family, MAX_TRIED).files) {
          const [found] = yield* findServers(root, file, (program) => running.has(keyOf(root, program)))
          if (!found) continue
          const env = yield* login
          if (!mayRun()) return null
          const { server } = yield* Effect.acquireRelease(
            Effect.sync(() => obtain(found, root, env)),
            (one) => Effect.sync(() => release(one)),
          )
          yield* Effect.promise(() => server.settled)
          // As a linter, when that is all there is. One that failed is asked, and says why.
          if (server.state()._tag === 'Ready' && !server.supports('workspace/symbol')) continue
          const answer = yield* symbolsOf(root, server, family, query)
          return { ...answer, complete: answer.complete && families.length === 1 }
        }
      return yield* new Rejected({ message: 'No language server for this project.' })
    },
    Effect.scoped,
    Effect.provideContext(context),
  )
  return {
    OpenDocument: ({ path, place }: At) =>
      Stream.callback<DocumentState, Rejected>(
        Effect.fnUntraced(function* (queue) {
          const root = yield* rootOf(place)
          const file = yield* fileOf(root, path)
          const language = languageOf(file)
          if (language === null) return void Queue.endUnsafe(queue)
          const document = yield* Effect.acquireRelease(
            Effect.sync(() => open(root, file, language)),
            (document) => Effect.sync(() => close(document)),
          )
          const listener = () => void Queue.offerUnsafe(queue, stateOf(document))
          yield* Effect.acquireRelease(
            Effect.sync(() => document.listeners.add(listener)),
            () => Effect.sync(() => document.listeners.delete(listener)),
          )
          // Before that it would seem to have none.
          if (document.isKnown) listener()
        }),
        // Each one says everything.
        { bufferSize: 1, strategy: 'sliding' },
      ),

    SyncDocument: Effect.fnUntraced(function* ({ path, place, text }: At & { readonly text: string }) {
      const root = yield* rootOf(place)
      const document = documents.get(join(root, yield* fileOf(root, path)))
      if (!document) return yield* new Rejected({ message: `${path} is not open.` })
      if (document.text === text) return document.version
      document.text = text
      document.version++
      for (const { server } of document.servers) server.sync({ ...document, text })
      return document.version
    }),

    StopLanguageServers: ({ place }: { readonly place: Place }) =>
      Effect.map(rootOf(place), (root) => {
        for (const [key, document] of documents) if (document.root === root) documents.delete(key)
        for (const one of [...running.values()]) if (one.root === root) stop(one)
      }),

    Hover: Effect.fnUntraced(function* (at: Where) {
      const document = yield* documentAt(at)
      const answers = yield* ask(document, 'textDocument/hover', () => place(document, at.position))
      return answers
        .map(({ answer }) => protocol.readHover(answer))
        .filter(Boolean)
        .join('\n\n')
    }),

    Complete: Effect.fnUntraced(function* ({
      position,
      typed,
      ...at
    }: Where & { readonly typed: string | null }): Effect.fn.Return<Completions, Rejected> {
      const document = yield* documentAt(at)
      const line = document.text?.split('\n', position.line + 1)[position.line] ?? ''
      const answers = yield* ask(
        document,
        'textDocument/completion',
        () => ({
          ...place(document, position),
          context: typed === null ? { triggerKind: 1 } : { triggerKind: 2, triggerCharacter: typed },
        }),
        (able) =>
          typed === null
            ? able
            : able.filter((server) => {
                const { triggerCharacters } = server.optionsOf('textDocument/completion')
                return Array.isArray(triggerCharacters) && triggerCharacters.includes(typed)
              }),
      )
      const lists = answers.map(({ answer, server }) => ({ server, ...protocol.readCompletions(answer) }))
      const all = lists.flatMap(({ items, server }) => items.map((one) => ({ ...one, server })))
      const { best, cut } = bestOf(all, line.slice(0, position.character))
      document.completions = { id: nextList++, items: best }
      return {
        id: document.completions.id,
        complete: !cut && lists.every(({ complete }) => complete),
        items: best.map(({ item }) => protocol.completionOf(item)),
      }
    }),

    DescribeCompletion: Effect.fnUntraced(function* ({
      id,
      index,
      ...at
    }: At & { readonly id: number; readonly index: number }) {
      const document = yield* documentAt(at)
      const chosen = document.completions.id === id ? document.completions.items[index] : undefined
      if (!chosen) return { documentation: '', edits: [] }
      const { raw, server } = chosen
      const more = server.optionsOf('textDocument/completion').resolveProvider === true
      const item = more ? yield* tryTo(() => server.request('completionItem/resolve', raw)) : raw
      return protocol.describeItem(document.language, item)
    }),

    SignatureHelp: Effect.fnUntraced(function* (at: Where) {
      const document = yield* documentAt(at)
      const answers = yield* ask(document, 'textDocument/signatureHelp', () => place(document, at.position))
      return answers.map(({ answer }) => protocol.readSignature(answer)).find((signature) => signature !== null) ?? null
    }),

    FindDefinition: Effect.fnUntraced(function* (at: Where): Effect.fn.Return<Definition | null, Rejected> {
      const document = yield* documentAt(at)
      yield* mustBeAble(document, 'textDocument/definition', 'look up definitions')
      const answers = yield* ask(document, 'textDocument/definition', () => place(document, at.position))
      const [first] = answers
        .flatMap(({ answer }) => protocol.readLocations(answer))
        .flatMap((location) => protocol.locationIn(document.root, location) ?? [])
      if (!first) return null
      if (!isAbsolute(first.path)) return { _tag: 'Inside', ...first }
      const content = isCode(first.path) ? yield* tryTo(() => readContent('/', relative('/', first.path))) : null
      if (!content || !('text' in content)) return yield* new Rejected({ message: `${first.path} can’t be shown.` })
      return { _tag: 'Outside', ...first, text: content.text }
    }),

    FindReferences: Effect.fnUntraced(function* (at: Where) {
      const document = yield* documentAt(at)
      yield* mustBeAble(document, 'textDocument/references', 'look up references')
      const { root } = document
      const { answer: places, complete } = yield* everywhere(
        document,
        at.position,
        () =>
          ask(document, 'textDocument/references', () => ({
            ...place(document, at.position),
            context: { includeDeclaration: true },
          })).pipe(Effect.map((answers) => answers.flatMap(({ answer }) => protocol.readLocations(answer)))),
        (places) => places.map(({ uri }) => protocol.pathOf(root, uri)),
      )
      const found = yield* tryTo(() => linesAt(document, places))
      const isPartial = document.servers.some(({ server }) => server.partial)
      // Packages that only know it by that other name may not have been loaded.
      const isLost = isPartial && found.isExported && (yield* hasPackages(root).pipe(Effect.provideContext(context)))
      return { matches: found.matches, complete: complete && found.complete && !isLost }
    }),

    ListSymbols: Effect.fnUntraced(function* (at: At) {
      const document = yield* documentAt(at)
      yield* mustBeAble(document, 'textDocument/documentSymbol', 'list symbols')
      const { file, root } = document
      const answers = yield* ask(document, 'textDocument/documentSymbol', () => ({
        textDocument: { uri: uriIn(root, file) },
      }))
      return answers.flatMap(({ answer }) => protocol.readSymbols(root, file, answer))
    }),

    FindSymbols: Effect.fnUntraced(function* ({ query, ...at }: At & { readonly query: string }) {
      const document = yield* documentAt(at)
      const { file, language, root } = document
      const [server] = yield* Effect.promise(() => ableTo(document, 'workspace/symbol'))
      if (!server) return yield* searchSymbols({ place: at.place, query })
      // Half the project has any one letter.
      const files = yield* (query.length < 2 ? Effect.succeed([]) : filesWithPart(root, query)).pipe(
        Effect.provideContext(context),
        Effect.orElseSucceed(() => []),
      )
      const family = files.filter((path) => familyOf(path) === familyOf(file))
      const isPartial = server.partial || language === 'go'
      const answer = yield* symbolsOf(root, server, isPartial ? family : [], query)
      // Without a file there can be one all the same: servers also find letters that aren't next to each other.
      const isAll = files.length > 0 && family.length === files.length
      return { ...answer, complete: answer.complete && isAll }
    }),

    SearchSymbols: searchSymbols,

    RenameSymbol: Effect.fnUntraced(function* ({ name, position, ...at }: Where & { readonly name: string }) {
      const document = yield* documentAt(at)
      yield* mustBeAble(document, 'textDocument/rename', 'rename')
      const { file, root } = document
      const askedAt = Date.now()
      const here = place(document, position)
      const where = { start: position, end: position }
      const rename = Effect.fnUntraced(function* (definition: Found | undefined) {
        // Where a name is imported, TypeScript would only give it another name in this file. Asked at its definition,
        // it renames it everywhere, but maybe not here: this can be another name for the same thing.
        const there = definition && { textDocument: { uri: definition.uri }, position: definition.range.start }
        for (const target of there ? [there, here] : [here]) {
          const answers = yield* ask(
            document,
            'textDocument/rename',
            () => ({ ...target, newName: name }),
            (able) => able.slice(0, 1),
          ).pipe(Effect.catch((error) => (target === here ? Effect.fail(error) : Effect.succeed([]))))
          const files = answers.flatMap(({ answer }) => protocol.readWorkspaceEdit(root, answer ?? {}) ?? [])
          const isHere = files.some(
            ({ edits, path }) => path === file && edits.some(({ range }) => overlaps(range, where)),
          )
          if (!isHere) continue
          const strange = files.find(({ path }) => isAbsolute(path) || isPackage(path))
          if (!strange) return files
          if (target === here)
            return yield* new Rejected({ message: `${strange.path} isn’t part of this project’s code.` })
        }
        return yield* new Rejected({ message: 'There is nothing to rename here.' })
      })
      const { answer: files, complete } = yield* everywhere(
        document,
        position,
        ([definition]) => rename(definition),
        (files) => files.map(({ path }) => path),
      )
      return { edits: { files, askedAt }, complete }
    }),

    EditsForMove: Effect.fnUntraced(function* ({ path, place, to }: At & { readonly to: string }) {
      const root = yield* rootOf(place)
      const askedAt = Date.now()
      const file = yield* tryTo(async () => relative(root, await toChange(root, path)))
      const target = yield* tryTo(async () => relative(root, await toChange(root, to)))
      const isFolder = yield* tryTo(async () => (await stat(join(root, file))).isDirectory())
      const able = [...running.values()].filter(
        (one) => one.root === root && one.server.followsMove(isFolder ? null : file),
      )
      const answers = yield* Effect.forEach(
        able,
        Effect.fnUntraced(function* (one) {
          const { server } = yield* Effect.acquireRelease(
            Effect.sync(() => hold(one)),
            (one) => Effect.sync(() => release(one)),
          )
          const files = [{ oldUri: uriIn(root, file), newUri: uriIn(root, target) }]
          const asked = tryTo(() => server.request('workspace/willRenameFiles', { files }))
          if (!server.partial) return { answer: yield* asked, complete: true }
          const importing = yield* filesImporting(root, file).pipe(Effect.provideContext(context))
          return yield* withLoaded(root, server, importing, asked)
        }),
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: MOVE_TIMEOUT,
          orElse: () => new Rejected({ message: 'The language server took too long.' }),
        }),
      )
      const isMoved = (path: string) => path === file || path.startsWith(`${file}/`)
      const all = answers.flatMap(({ answer }) => protocol.readWorkspaceEdit(root, answer ?? {}) ?? [])
      // Each package can have a TypeScript of its own, and they say the same about a file.
      const files = [...new Map(all.map((one) => [one.path, one])).values()]
        .filter(({ path }) => !isAbsolute(path) && !isPackage(path))
        .map(({ edits, path }) => ({ edits, path: isMoved(path) ? target + path.slice(file.length) : path }))
      return { edits: { files, askedAt }, complete: answers.every(({ complete }) => complete) }
    }),

    FormatDocument: Effect.fnUntraced(function* ({
      insertSpaces,
      onSave,
      tabSize,
      ...at
    }: At & { readonly tabSize: number; readonly insertSpaces: boolean; readonly onSave: boolean }) {
      const document = yield* documentAt(at)
      const { file, root } = document
      yield* look(root)
      const text = document.text ?? ''
      const servers = onSave
        ? yield* Effect.filter(document.servers, ({ server }) => Effect.promise(() => server.isChosen(file)))
        : document.servers
      const askThose = (withOwnStyle: boolean) =>
        ask(
          // Only these are waited for.
          { ...document, servers: servers.filter(({ server }) => server.ownStyle === withOwnStyle) },
          'textDocument/formatting',
          () => ({ textDocument: { uri: uriIn(root, file) }, options: { tabSize, insertSpaces } }),
          (able) => able.slice(-1),
        )
      const [chosen] = yield* askThose(false)
      // Null is what Biome says when its formatter is off, and others when the text is fine as it is.
      if (chosen?.answer) return protocol.readTextEdits(chosen.answer)
      const pretty = yield* prettied(root, file, text, onSave ? ON_SAVE : 30_000).pipe(Effect.provideContext(context))
      if (pretty !== null) {
        const end = { line: text.split('\n').length, character: 0 }
        return pretty === text ? [] : [{ range: { start: { line: 0, character: 0 }, end }, text: pretty }]
      }
      if (onSave) return []
      const [other] = yield* askThose(true)
      if (!other && !chosen) return yield* new Rejected({ message: 'No formatter for this file.' })
      return protocol.readTextEdits(other?.answer)
    }),

    QuickFixes: Effect.fnUntraced(function* ({ range, ...at }: At & { readonly range: Range }) {
      const document = yield* documentAt(at)
      const { file, root } = document
      const askedAt = Date.now()
      const answers = yield* ask(document, 'textDocument/codeAction', (server) => ({
        textDocument: { uri: uriIn(root, file) },
        range,
        context: {
          diagnostics: server
            .problems(file)
            .flatMap(({ items }) => items)
            .filter(({ problem }) => overlaps(problem.range, range))
            .map(({ raw }) => raw),
          only: ['quickfix'],
          triggerKind: 1,
        },
      }))
      return yield* tryTo(async () => {
        const offered = answers.flatMap(({ answer, server }) =>
          protocol.readActions(answer).map((action) => ({ ...action, server })),
        )
        const fixes = await Promise.all(
          offered.slice(0, MAX_FIXES).map(async ({ edit, raw, server, title }) => {
            const known = edit ?? protocol.readEdit(await server.request('codeAction/resolve', raw).catch(() => null))
            const files = known === null ? null : protocol.readWorkspaceEdit(root, known)
            return files?.length && !files.some(({ path }) => isAbsolute(path) || isPackage(path))
              ? [{ title, edits: { files, askedAt } }]
              : []
          }),
        )
        return fixes.flat()
      })
    }),

    ApplyEdits: Effect.fnUntraced(function* ({
      edits,
      place,
      skips,
    }: {
      readonly place: Place
      readonly skips: boolean
      readonly edits: { readonly files: ReadonlyArray<FileEdits>; readonly askedAt: number }
    }) {
      const root = yield* rootOf(place)
      return yield* tryTo(() => applyEdits(root, edits.files, edits.askedAt, skips))
    }),
  }
})
