import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, relative, resolve, sep } from 'node:path'
import { Cache, Cause, Deferred, Effect, Fiber, FiberSet, Latch, Semaphore, Stream, SubscriptionRef } from 'effect'
import * as pty from 'node-pty'
import type { Place } from '../../shared/domain.ts'
import { ranAsText } from '../../shared/failure.ts'
import { Rejected } from '../../shared/rejected.ts'
import {
  type Command,
  isSameCommand,
  type Terminal,
  type TerminalEvent,
  TerminalId,
  type TypedLine,
} from '../../shared/rpc/terminal.ts'
import { Exec } from '../Exec.ts'
import { listFiles } from '../files/list.ts'
import { isInside } from '../files/paths.ts'
import { type Env, type EnvChange, FolderEnv, isLeftover, LoginEnv } from '../LoginEnv.ts'
import { beingMade, Threads } from '../Threads.ts'
import { Ports } from '../worktrees/Ports.ts'
import { seemsStrange } from '../worktrees/repo.ts'
import { makeOutputLog, type Reader } from './outputLog.ts'
import { endTerminal, folderOfProcess, isInForeground, listJobs } from './processes.ts'
import { commandLine, hasCommand, isInstalled, packageCommands, rootCommands } from './projectCommands.ts'
import { sawPass, testLine, withOwnTags } from './testRuns.ts'

/** How much of each terminal's output is kept, in characters. */
const REMEMBERED = 2 * 1024 * 1024
/** A program has to wait while the window is this far behind, until it is nearly up to date. */
const BEHIND = 512 * 1024
const CAUGHT_UP = 128 * 1024
/**
 * But never longer than this, in milliseconds: a hidden window hardly works, and node-pty throws away what is unread
 * 200 ms after a program ended.
 */
const LONGEST_PAUSE = 100
/** How long after some output the program has usually changed, in milliseconds. */
const NAME_DELAY = 300
/** When to look again for a program that starts later and prints nothing, in milliseconds after the look before. */
const LATER_LOOKS = [700, 1_500, 3_000, 6_000]
/** How long after its first output a typed line may still be about to end, in milliseconds. */
const ABOUT_TO_END = 1_000
/** Nobody is there to leave a pager. In the line, as the user's startup files may set their own. */
const NO_PAGER = 'export PAGER=cat GIT_PAGER=cat GH_PAGER=cat AWS_PAGER='

/** The user's own environment with all that a folder chooses, but without what is left over from starting this app. */
export const terminalEnv = (login: Env, folder: EnvChange = {}): Env => ({
  LANG: 'en_US.UTF-8',
  ...Object.fromEntries(
    Object.entries({
      ...Object.fromEntries(Object.entries(login).filter(([name]) => !isLeftover(name))),
      ...folder,
    }).filter((e): e is [string, string] => e[1] !== undefined),
  ),
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  TERM_PROGRAM: 'Hearthside',
})

interface Open {
  readonly id: TerminalId
  place: Place
  readonly command: Command | null
  readonly process: pty.IPty
  readonly log: ReturnType<typeof makeOutputLog>
  readonly readers: Set<{ readonly reader: Reader; readonly news: Latch.Latch }>
  ended: boolean
  /** Opens when it is closed. */
  readonly closed: Latch.Latch
  typedIn: boolean
  /** Whether the user's last key was ⌃C: a program may end well after it. */
  calledOff: boolean
  /** Set once a typed line has printed something. */
  lasting: ReturnType<typeof setTimeout> | null
  /** The jobs that the shell had before the user's first line. Null until they type. */
  startedWith: Fiber.Fiber<ReadonlySet<number>> | null
  /** Where the shell was when that was last looked up. */
  folder: string
  /** Set while the program has to wait. */
  pause: ReturnType<typeof setTimeout> | null
  nameCheck: ReturnType<typeof setTimeout> | null
  /** How often its name was looked up after some output. */
  looks: number
}

type Id = { readonly terminalId: TerminalId }
type Size = { readonly cols: number; readonly rows: number }

const nameOfFolder = (folder: string) => (folder === homedir() ? '~' : basename(folder) || folder)
const nameOfCommand = (command: Command) => {
  if (command.kind === 'line') return command.line
  if (command.kind !== 'test')
    return command.folder === '' ? command.name : `${basename(command.folder)} ${command.name}`
  return command.tests._tag === 'One' ? (command.tests.names.at(-1)?.join('…') ?? '') : basename(command.path)
}
/** `code` as shells count signals. */
const howItEnded = ({ command, log }: Open, code: number): Terminal['state'] =>
  code === 0 && command?.kind === 'test' && !sawPass(command.path, log.text())
    ? { _tag: 'NoPass' }
    : { _tag: 'Ended', code }
const isSamePlace = (a: Place, b: Place) => a.projectId === b.projectId && a.threadId === b.threadId

/** The file in `root` that a program running in `folder` means by `path`, relative to `root`. Null when there is none. */
const locate = async (path: string, root: string, folder: string) => {
  const inside = await realpath(root)
  // Git puts these letters before the paths in a diff.
  const names = [path.replace(/^~(?=\/)/, homedir()), path.replace(/^[ab]\//, '')]
  for (const candidate of names.flatMap((name) => [resolve(folder, name), resolve(root, name)])) {
    const file = await realpath(candidate).catch(() => null)
    if (file === null || !file.startsWith(inside + sep)) continue
    if ((await stat(file)).isFile()) return relative(inside, file)
  }
  return null
}

/** The only file that ends with `path`: Go and the tools of a package name files from a folder that they don't tell. */
const onlyOne = (path: string, files: ReadonlyArray<string>) => {
  const ending = `/${path.replace(/^\.\//, '')}`
  const [found, another] = files.filter((file) => file.endsWith(ending))
  return another === undefined ? found : undefined
}

/** Handles `TerminalRpc`. Every terminal ends with the scope, or with the thread, project or worktree that it belongs to. */
export const terminalHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const exec = yield* Exec
  const ports = yield* Ports
  const ownLogin = yield* LoginEnv
  const folderEnv = yield* FolderEnv
  const scope = yield* Effect.scope
  const login = Effect.map(ownLogin, (env) => terminalEnv(env))
  const shell = Effect.map(login, ({ SHELL = '/bin/zsh' }) => SHELL)
  const open = new Map<TerminalId, Open>()
  const list = yield* SubscriptionRef.make<ReadonlyArray<Terminal>>([])
  const run = yield* FiberSet.makeRuntime()

  /** For a moment: links are looked for in every line that the mouse passes. */
  const filesIn = yield* Cache.make({
    capacity: 4,
    timeToLive: '10 seconds',
    lookup: (root: string) => Effect.provideService(listFiles(root), Exec, exec),
  })

  const patch = (id: TerminalId, change: Partial<Pick<Terminal, 'name' | 'place' | 'state'>>) =>
    SubscriptionRef.update(list, (all) => all.map((one) => (one.id === id ? { ...one, ...change } : one)))

  const close = Effect.fnUntraced(
    function* (id: TerminalId) {
      const terminal = open.get(id)
      if (!terminal) return
      open.delete(id)
      terminal.closed.openUnsafe()
      for (const { news } of terminal.readers) news.openUnsafe()
      yield* SubscriptionRef.update(list, (all) => all.filter((one) => one.id !== id))
      if (!terminal.ended) yield* endTerminal(terminal.process.pid)
    },
    Effect.provideService(Exec, exec),
    Effect.uninterruptible,
  )
  yield* Effect.addFinalizer(() => Effect.forEach([...open.keys()], close, { concurrency: 'unbounded', discard: true }))

  // Nobody could find them any more.
  yield* threads.workspace.pipe(
    Stream.runForEach(() =>
      Effect.forEach(
        open.values(),
        // Not from what the stream tells: that may be older than the chat of a new terminal.
        (terminal) => {
          const { id, place } = terminal
          if (place.threadId === null) return Effect.catch(threads.findProject(place.projectId), () => close(id))
          return threads.findThread(place.threadId).pipe(
            Effect.flatMap(({ projectId }) => {
              if (projectId === place.projectId) return Effect.void
              // It goes along with a chat that moved, and runs on where it is.
              terminal.place = { ...place, projectId }
              return patch(id, { place: terminal.place })
            }),
            Effect.catch(() => close(id)),
          )
        },
        { concurrency: 'unbounded', discard: true },
      ),
    ),
    Effect.forkScoped,
  )

  const resume = (terminal: Open) => {
    if (terminal.pause === null) return
    clearTimeout(terminal.pause)
    terminal.pause = null
    terminal.process.resume()
  }
  const log = (terminal: Open, event: Parameters<Open['log']['add']>[0]) => {
    terminal.log.add(event)
    let behind = 0
    for (const { news, reader } of terminal.readers) {
      news.openUnsafe()
      behind = Math.max(behind, reader.unread())
    }
    if (behind < BEHIND || terminal.pause !== null || terminal.ended) return
    terminal.process.pause()
    terminal.pause = setTimeout(resume, LONGEST_PAUSE, terminal)
  }

  /** The program that a shell runs now, null when it waits for the user. */
  const programIn = Effect.fnUntraced(function* ({ process }: Open) {
    const name = basename(process.process ?? '')
    const own = basename(yield* shell)
    // On a Mac, `sh` turns into `bash`.
    return ['', own, own === 'sh' ? 'bash' : own].includes(name) ? null : name
  })
  /** What closing the terminal would stop, null when that is only a shell waiting for the user. */
  const runningIn = Effect.fnUntraced(
    function* (terminal: Open) {
      if (terminal.ended) return null
      if (terminal.command !== null) return nameOfCommand(terminal.command)
      // Not by name: a script may run in the same shell.
      if (!(yield* isInForeground(terminal.process.pid))) return basename(terminal.process.process)
      if (terminal.startedWith === null) return null
      const startedWith = yield* Fiber.join(terminal.startedWith)
      return (yield* listJobs(terminal.process.pid)).find(({ pid }) => !startedWith.has(pid))?.name ?? null
    },
    Effect.provideService(Exec, exec),
  )
  const updateFolder = Effect.fnUntraced(
    function* (terminal: Open) {
      if (!terminal.ended) terminal.folder = (yield* folderOfProcess(terminal.process.pid)) ?? terminal.folder
    },
    Effect.provideService(Exec, exec),
  )
  const setName = Effect.fnUntraced(function* ({ id }: Open, name: string) {
    if (SubscriptionRef.getUnsafe(list).some((one) => one.id === id && one.name !== name)) yield* patch(id, { name })
  })
  const updateName = Effect.fnUntraced(function* (terminal: Open) {
    if (terminal.ended) return
    terminal.looks += 1
    const look = terminal.looks
    let program = yield* programIn(terminal)
    if (program === null) yield* updateFolder(terminal)
    yield* setName(terminal, program ?? nameOfFolder(terminal.folder))
    for (const delay of LATER_LOOKS) {
      if (program !== null) return
      yield* Effect.sleep(delay)
      if (terminal.ended || terminal.looks !== look) return
      program = yield* programIn(terminal)
      if (program !== null) yield* setName(terminal, program)
    }
  })

  const start = Effect.fnUntraced(function* (
    of: Pick<Terminal, 'place' | 'command'>,
    line: { readonly file: string; readonly args: Array<string>; readonly cwd: string; readonly env?: Env },
    size: { readonly cols: number; readonly rows: number },
    env: Env,
    /** Instead of showing how it ended. */
    whenEnded?: (terminal: Open, code: number) => Effect.Effect<void>,
  ) {
    const { args, cwd, file } = line
    // Commands may start in a folder of the place's.
    const root = yield* threads.folderOf(of.place)
    const own = yield* ports.envOf(of.place.projectId, root)
    const process = yield* Effect.try({
      try: () =>
        pty.spawn(file, args, {
          name: 'xterm-256color',
          cwd,
          env: { ...env, ...own, ...line.env },
          cols: size.cols,
          rows: size.rows,
        }),
      catch: () => new Rejected({ message: `${file} could not be started.` }),
    })
    const terminal: Open = {
      id: TerminalId.make(randomUUID()),
      ...of,
      process,
      log: makeOutputLog(REMEMBERED, size),
      readers: new Set(),
      ended: false,
      closed: Latch.makeUnsafe(false),
      typedIn: false,
      calledOff: false,
      lasting: null,
      startedWith: null,
      folder: cwd,
      pause: null,
      nameCheck: null,
      looks: 0,
    }
    open.set(terminal.id, terminal)
    process.onData((data) => {
      log(terminal, { _tag: 'Output', data })
      if (terminal.command?.kind === 'line')
        terminal.lasting ??= setTimeout(
          () => run(patch(terminal.id, { state: { _tag: 'Running', lasts: true } })),
          ABOUT_TO_END,
        )
      if (terminal.command !== null) return
      // Programs start and end with output, if only the line that the user entered.
      terminal.nameCheck ??= setTimeout(() => {
        terminal.nameCheck = null
        run(updateName(terminal))
      }, NAME_DELAY)
    })
    process.onExit(({ exitCode, signal }) => {
      terminal.ended = true
      if (terminal.pause !== null) clearTimeout(terminal.pause)
      const code = signal ? 128 + signal : exitCode
      if (whenEnded) return void run(whenEnded(terminal, code))
      // A shell that ends by itself has something to say about that.
      if (terminal.command === null && terminal.typedIn) run(close(terminal.id))
      else run(patch(terminal.id, { state: howItEnded(terminal, code) }))
    })
    const { command, id, place } = terminal
    const letIn = yield* Deferred.make<void, Rejected>()
    // Removing the worktree interrupts what works in it.
    const stay = Deferred.succeed(letIn, undefined).pipe(
      Effect.andThen(terminal.closed.await),
      Effect.onInterrupt(() => close(id)),
    )
    run(
      threads.workIn(root, stay).pipe(Effect.catch((error) => Effect.andThen(close(id), Deferred.fail(letIn, error)))),
    )
    yield* Deferred.await(letIn)
    const name = command === null ? nameOfFolder(cwd) : nameOfCommand(command)
    return { id, place, root, command, name, state: { _tag: 'Running' } } satisfies Terminal
  })

  const openShell = Effect.fnUntraced(function* (place: Place, root: string, size: Size) {
    const [file, env] = [yield* shell, yield* login]
    return yield* start({ place, command: null }, { file, args: ['-l'], cwd: root }, size, env).pipe(
      Effect.tap((terminal) => SubscriptionRef.update(list, (all) => [...all, terminal])),
      Effect.map(({ id }) => id),
      Effect.uninterruptible,
    )
  })
  /** With `-i` for the user's aliases. */
  const openLine = Effect.fnUntraced(function* (place: Place, root: string, command: TypedLine, size: Size) {
    const { threadId } = place
    if (threadId === null) return yield* new Rejected({ message: 'Only a chat can hear how it ends.' })
    const [file, env] = [yield* shell, yield* login]
    yield* threads.noteBack(threadId)
    const haltsBefore = yield* threads.haltsOf(threadId)
    const tell = Effect.fnUntraced(function* ({ calledOff, id, log }: Open, code: number) {
      // Whoever closed it, or quits, wants no more of it.
      if (!open.has(id)) return
      yield* close(id)
      if (calledOff) return
      const ran = { command: command.line, code }
      const message = { text: ranAsText(ran, log.text()), images: [], ran }
      yield* Effect.ignore(threads.tellRan(threadId, message, haltsBefore), { log: 'Error' })
    })
    const args = ['-l', '-i', '-c', `${NO_PAGER}\n${command.line}`]
    return yield* start({ place, command }, { file, args, cwd: root }, size, env, tell).pipe(
      // A quick one may be over by now.
      Effect.tap((terminal) =>
        SubscriptionRef.update(list, (all) => (open.has(terminal.id) ? [...all, terminal] : all)),
      ),
      Effect.map(({ id }) => id),
      Effect.uninterruptible,
    )
  })
  const openCommand = Effect.fnUntraced(
    function* (place: Place, root: string, command: Exclude<Command, TypedLine>, size: Size) {
      // What still runs in the folder that a chat has left goes on with the code there.
      const here = SubscriptionRef.getUnsafe(list).filter((one) => one.root === root && isSamePlace(one.place, place))
      const earlier =
        here.find((one) => one.command && isSameCommand(one.command, command)) ??
        // Trying one test after the other must not leave a tab for each.
        (command.kind === 'test'
          ? here.find((one) => one.command?.kind === 'test' && one.state._tag !== 'Running')
          : undefined)
      const isRunning = earlier?.state._tag === 'Running'
      if (isRunning && command.kind !== 'test') return earlier.id
      if (command.kind !== 'test' && !(yield* hasCommand(root, command)))
        return yield* new Rejected({ message: `${command.name} is no longer in this project.` })
      const line = yield* command.kind === 'test' ? testLine(root, command) : commandLine(root, command)
      const isStrange = yield* Effect.provideService(seemsStrange(line.cwd), Exec, exec)
      // A test can start further up, where nothing says what the project's own folder chooses.
      const chooses = isInside(root, line.cwd) ? line.cwd : root
      // A stranger's code chooses no versions or variables.
      const env = terminalEnv(yield* ownLogin, isStrange ? {} : yield* folderEnv(chooses))
      if (!(yield* isInstalled(line.file, env.PATH ?? '')))
        return yield* new Rejected({ message: `${basename(line.file)} is not installed.` })
      const tagged = yield* withOwnTags(line, env)
      return yield* Effect.gen(function* () {
        // Tests are asked for again because the code is new. Two runs at once could want the same port or files.
        const old = isRunning ? open.get(earlier.id) : undefined
        if (old) yield* endTerminal(old.process.pid)
        const terminal = yield* start({ place, command }, tagged, size, env)
        yield* SubscriptionRef.update(list, (all) =>
          // In the tab of the earlier run, if that is still there.
          all.some(({ id }) => id === earlier?.id)
            ? all.map((one) => (one.id === earlier?.id ? terminal : one))
            : [...all, terminal],
        )
        if (earlier) yield* close(earlier.id)
        return terminal.id
      }).pipe(Effect.uninterruptible)
    },
    Effect.provideService(Exec, exec),
    // Or choosing a command twice would start it twice.
    (yield* Semaphore.make(1)).withPermit,
  )

  return {
    WatchTerminals: () => SubscriptionRef.changes(list),

    OpenTerminal: Effect.fnUntraced(
      function* ({ command, place, ...size }: Size & { readonly place: Place; readonly command: Command | null }) {
        // Until then the chat's folder is the project's, which its agent won't work in.
        if (command?.kind === 'line' && place.threadId !== null && (yield* threads.isPreparing(place.threadId)))
          return yield* beingMade
        const root = yield* threads.folderOf(place)
        if (!statSync(root, { throwIfNoEntry: false })?.isDirectory())
          return yield* new Rejected({ message: `${root} is not there any more.` })
        if (command === null) return yield* openShell(place, root, size)
        return yield* command.kind === 'line'
          ? openLine(place, root, command, size)
          : openCommand(place, root, command, size)
      },
      // It goes on when the window is loaded again, but preparing it, which can take seconds, doesn't hold up a quit.
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    ),

    CloseTerminal: Effect.fnUntraced(function* ({ ask, terminalId }: Id & { readonly ask: boolean }) {
      const terminal = open.get(terminalId)
      if (!terminal) return null
      const running = ask ? yield* runningIn(terminal) : null
      if (running !== null) return running
      yield* close(terminalId)
      return null
    }),

    WatchTerminal: ({ terminalId }: Id): Stream.Stream<TerminalEvent> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const terminal = open.get(terminalId)
          if (!terminal) return Stream.empty
          const mine = { reader: terminal.log.reader(), news: Latch.makeUnsafe(false) }
          yield* Effect.acquireRelease(
            Effect.sync(() => terminal.readers.add(mine)),
            () => Effect.sync(() => terminal.readers.delete(mine)),
          )
          const next: Effect.Effect<TerminalEvent, Cause.Done> = Effect.suspend(() => {
            const event = mine.reader.next()
            if (terminal.pause !== null && [...terminal.readers].every(({ reader }) => reader.unread() < CAUGHT_UP))
              resume(terminal)
            if (event !== null) return Effect.succeed(event)
            if (!open.has(terminalId)) return Cause.done()
            mine.news.closeUnsafe()
            return Effect.andThen(mine.news.await, next)
          })
          return Stream.fromEffectRepeat(next)
        }),
      ),

    WriteTerminal: Effect.fnUntraced(function* ({ data, terminalId }: Id & { readonly data: string }) {
      const terminal = open.get(terminalId)
      if (!terminal || terminal.ended) return
      terminal.typedIn = true
      // What the screen answers by itself is no key.
      if (!data.startsWith('\x1b')) terminal.calledOff = data.endsWith('\x03')
      const isLine = /[\r\n]/.test(data)
      // At the first key, so that Enter needs no wait. Not at what the screen answers to a startup file.
      if (terminal.command === null && (isLine || !data.startsWith('\x1b')))
        terminal.startedWith ??= run(
          Effect.map(
            Effect.provideService(listJobs(terminal.process.pid), Exec, exec),
            (jobs) => new Set(jobs.map(({ pid }) => pid)),
          ),
        )
      // Once the line runs, its own jobs would be among them.
      if (isLine && terminal.startedWith) yield* Fiber.join(terminal.startedWith)
      if (!terminal.ended) terminal.process.write(data)
    }),

    ResizeTerminal: ({ cols, rows, terminalId }: Id & Size) =>
      Effect.try(() => {
        const terminal = open.get(terminalId)
        if (!terminal || terminal.ended) return
        terminal.process.resize(cols, rows)
        log(terminal, { _tag: 'Resized', cols, rows })
        // It fails when the program ended a moment ago, and we have yet to hear of that.
      }).pipe(Effect.ignore),

    ClearTerminal: ({ terminalId }: Id) =>
      Effect.sync(() => {
        const terminal = open.get(terminalId)
        if (terminal) log(terminal, { _tag: 'Cleared' })
      }),

    LocateFiles: Effect.fnUntraced(function* ({ paths, terminalId }: Id & { readonly paths: ReadonlyArray<string> }) {
      const terminal = open.get(terminalId)
      if (!terminal) return paths.map(() => null)
      const root = yield* threads.folderOf(terminal.place)
      if (terminal.command === null) yield* updateFolder(terminal)
      const located = yield* Effect.promise(() => Promise.all(paths.map((path) => locate(path, root, terminal.folder))))
      if (!located.includes(null)) return located
      const files = yield* Cache.get(filesIn, root).pipe(Effect.orElseSucceed(() => []))
      return yield* Effect.forEach(located, (file, index) => {
        const found = file === null ? onlyOne(paths[index] ?? '', files) : undefined
        // A link may lead outside.
        return found === undefined ? Effect.succeed(file) : Effect.promise(() => locate(found, root, root))
      })
    }),

    ListCommands: Effect.fnUntraced(
      function* ({ place, where }: { readonly place: Place; readonly where: 'root' | 'packages' }) {
        const root = yield* threads.folderOf(place)
        return yield* where === 'root' ? rootCommands(root) : packageCommands(root)
      },
      Effect.provideService(Exec, exec),
    ),
  }
})
