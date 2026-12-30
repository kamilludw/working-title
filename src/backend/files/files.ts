import { lstat, mkdir, readFile, rename, stat, statfs, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { Effect, Stream } from 'effect'
import type { Place } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import {
  type FileContent,
  type FileKind,
  type FileNow,
  type FileStyle,
  FilesRpc,
  type FileVersion,
  isPage,
  NO_STYLE,
  opensOutside,
  type SaveResult,
  type Written,
} from '../../shared/rpc/files.ts'
import { Desktop } from '../Desktop.ts'
import type { Exec } from '../Exec.ts'
import { unhurried } from '../git/handlers.ts'
import { recase } from '../git/recase.ts'
import type { LoginEnv } from '../LoginEnv.ts'
import { Threads } from '../Threads.ts'
import { unreadable } from '../unreadable.ts'
import { Watch } from '../Watch.ts'
import { contentOf, encode, tooLarge, versionOf } from './content.ts'
import { listFiles, listFolder } from './list.ts'
import { toChange, toRead, toReadAnywhere, toWrite } from './paths.ts'
import { findInText, findReplaceable, replaceIn } from './replace.ts'
import { search } from './search.ts'
import { concerns, following, Watcher } from './Watcher.ts'

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code
const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(error) ?? '')
const REASONS: Readonly<Record<string, string>> = {
  ENOENT: 'is not there any more.',
  EEXIST: 'is there already.',
  ENOTDIR: 'is not in a folder.',
  EACCES: 'is not yours to change.',
  EPERM: 'is not yours to change.',
  EROFS: 'is on a disk that can’t be changed.',
  ENOSPC: 'doesn’t fit: the disk is full.',
  ENAMETOOLONG: 'is too long a name.',
}
export const rejected = (path: string) => (error: unknown) => {
  if (error instanceof Rejected) return error
  const reason = REASONS[codeOf(error) ?? '']
  return new Rejected({ message: reason ? `${path || 'The folder'} ${reason}` : (error as Error).message })
}
const unlisted = (path: string) => (error: unknown) => {
  const why = unreadable(error, 'folder')
  return why ? new Rejected({ message: why }) : rejected(path)(error)
}
/** File system work on `path`. */
const io = <A>(path: string, run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: rejected(path) })

const contentAt = async (path: string, find: () => Promise<string>): Promise<FileContent> => {
  try {
    const real = await find()
    const info = await stat(real)
    if (info.isDirectory()) return { _tag: 'Unreadable', why: 'This is a folder.' }
    // Reading a pipe would wait for ever.
    if (!info.isFile()) return { _tag: 'Unreadable', why: 'Not a text file.' }
    return tooLarge(info.size) ?? contentOf(path, await readFile(real), info.mode & 0o777)
  } catch (error) {
    if (isGone(error)) return { _tag: 'Missing' }
    const why = unreadable(error, 'file')
    if (why) return { _tag: 'Unreadable', why }
    throw error
  }
}

export const readContent = (root: string, path: string) => contentAt(path, () => toRead(root, path))

/** By the path that the window has for the file. They go on from the clock, so none is lower after a restart. */
const writeNumbers = new Map<string, number>()
const FIRST = Date.now()
let latest = FIRST
const noteWrite = (root: string, path: string) => {
  latest++
  writeNumbers.set(join(root, path), latest)
  return latest
}
export const readNow = async (root: string, path: string): Promise<FileNow> => {
  // Before it is read, so that this is never too high.
  const writeNumber = writeNumbers.get(join(root, path)) ?? FIRST
  return { content: await readContent(root, path), writeNumber }
}

export const isDiskFull = (error: unknown) => codeOf(error) === 'ENOSPC'
/** What the disk may need for itself when a file changes. */
const SPARE = 64 * 1024

/** Writing empties a file first, so without room for the new text nothing would be left of it. */
const overwrite = async (file: string, bytes: Buffer, old: Buffer) => {
  const disk = await statfs(dirname(file))
  if (disk.bavail * disk.bsize < bytes.length + SPARE)
    throw Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' })
  try {
    await writeFile(file, bytes)
  } catch (error) {
    await writeFile(file, old).catch(() => {})
    throw error
  }
}

/** Writes into the file rather than replacing it, so that its mode, links and owner stay. */
export const saveText = async (
  root: string,
  path: string,
  text: string,
  version: FileVersion | null,
  /** For what the file can't tell, as when it is empty or gone. */
  style: FileStyle = NO_STYLE,
): Promise<SaveResult> => {
  const file = await toWrite(root, path)
  const changed = async (): Promise<SaveResult> => {
    // This tells the window something too. Whoever watches has to tell what comes after it, also what it told before.
    noteWrite(root, path)
    return { _tag: 'Changed', now: await readNow(root, path) }
  }
  if (version === null) {
    const bytes = encode(text, Buffer.alloc(0), style)
    await mkdir(dirname(file), { recursive: true })
    try {
      await writeFile(file, bytes, { flag: 'wx', ...(style.mode !== null && { mode: style.mode }) })
    } catch (error) {
      if (codeOf(error) === 'EEXIST') return changed()
      throw error
    }
    return { _tag: 'Saved', version: versionOf(bytes), writeNumber: noteWrite(root, path) }
  }
  const old = await readFile(file).catch((error) => {
    if (codeOf(error) === 'ENOENT') return null
    throw error
  })
  if (old === null || versionOf(old) !== version) return changed()
  const bytes = encode(text, old, style)
  await overwrite(file, bytes, old)
  return { _tag: 'Saved', version: versionOf(bytes), writeNumber: noteWrite(root, path) }
}

export const create = async (root: string, path: string, kind: FileKind) => {
  const target = await toChange(root, path)
  await mkdir(dirname(target), { recursive: true })
  if (kind === 'folder') await mkdir(target)
  else await writeFile(target, '', { flag: 'wx' })
}

const isSameBut = (a: string, b: string) => a !== b && a.normalize().toLowerCase() === b.normalize().toLowerCase()
/** Gives the real paths before and after when only capitals changed, on a disk that ignores them. */
export const move = async (root: string, path: string, to: string) => {
  const [from, target] = [await toChange(root, path), await toChange(root, to)]
  const [old, there] = [await lstat(from), await lstat(target).catch(() => null)]
  // The same file when only capitals change, on a disk that ignores them.
  if (there && there.ino !== old.ino) throw new Rejected({ message: `${to} is there already.` })
  await mkdir(dirname(target), { recursive: true })
  await rename(from, target)
  return there && isSameBut(from, target) ? { from, to: target } : null
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

export const filesHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const desktop = yield* Desktop
  const watcher = yield* Watcher
  const watch = yield* Watch
  const context = yield* Effect.context<Exec | LoginEnv>()

  /** `read` now, and again after a change that `matters` to `path`. Only tells what is different from before. */
  const watching = <A>(
    { path, place }: { readonly path: string; readonly place: Place },
    matters: (changed: string, path: string) => boolean,
    read: (root: string) => Effect.Effect<A, Rejected, Exec>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const root = yield* threads.folderOf(place)
        const target = yield* following(root, path)
        const changes = Stream.merge(yield* watcher.changes(root), target.changes)
        const isAbout = (paths: ReadonlyArray<string>) => {
          const names = target.names().map((name) => name.normalize())
          return paths.some((changed) => names.some((name) => matters(changed.normalize(), name)))
        }
        return Stream.succeed(null).pipe(
          Stream.concat(Stream.filter(changes, isAbout)),
          Stream.mapEffect(() => Effect.andThen(target.look, read(root))),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        )
      }),
    ).pipe(Stream.provideContext(context))

  /** Work on the folder of a place. */
  const inFolder = <A, R>(place: Place, work: (root: string) => Effect.Effect<A, Rejected, R>) =>
    Effect.flatMap(threads.folderOf(place), work)

  /** The path is the agent's: the window only says which change it means. */
  const writtenPath = Effect.fnUntraced(function* ({ index, itemId, threadId }: Written) {
    const item = (yield* threads.peek(threadId))?.items.find(({ id }) => id === itemId)
    const changes = item?.status === 'completed' && item.content._tag === 'FileChange' ? item.content.changes : []
    const path = changes[index]?.path
    if (path === undefined || !isAbsolute(path))
      return yield* new Rejected({ message: 'No change to a file outside this chat’s folder.' })
    return path
  })
  const noLonger = (path: string) => new Rejected({ message: `${path} is no longer there.` })
  /** Where it is, links followed. */
  const locateWritten = Effect.fnUntraced(function* (of: Written) {
    const path = yield* writtenPath(of)
    const find = () => toReadAnywhere(path).catch((error) => Promise.reject(isGone(error) ? noLonger(path) : error))
    return yield* io(path, find)
  })

  return FilesRpc.of({
    WatchFolder: ({ path, place }) =>
      watching(
        { path, place },
        (changed, path) => concerns(changed, path) || parentOf(changed) === path || changed.endsWith('.gitignore'),
        (root) =>
          listFolder(root, path).pipe(
            // Tools remove a folder and make it again. Without the place's own folder there is nothing.
            Effect.catch((error) =>
              path !== '' && isGone(error) ? Effect.succeed([]) : Effect.fail(unlisted(path)(error)),
            ),
            // Not the end of the stream, so that it keeps looking.
            Effect.result,
          ),
      ),
    WatchFile: ({ path, place }) => watching({ path, place }, concerns, (root) => io(path, () => readNow(root, path))),
    SaveFile: ({ path, place, style, text, version }) =>
      inFolder(place, (root) => io(path, () => saveText(root, path, text, version, style))),
    CreateFile: ({ kind, path, place }) => inFolder(place, (root) => io(path, () => create(root, path, kind))),
    MoveFile: ({ path, place, to }) =>
      Effect.gen(function* () {
        const recased = yield* inFolder(place, (root) => io(path, () => move(root, path, to)))
        if (!recased) return null
        return yield* recase(recased.from, recased.to).pipe(
          Effect.as(null),
          Effect.catch(({ message }) => Effect.succeed(`Renamed, but git still has the old name: ${message}`)),
        )
      }).pipe(Effect.provideContext(context)),
    TrashFile: ({ path, place }) =>
      inFolder(place, (root) =>
        Effect.flatMap(
          io(path, () => toChange(root, path)),
          desktop.trash,
        ),
      ),
    RevealFile: ({ path, place }) =>
      inFolder(place, (root) =>
        Effect.flatMap(
          io(path, () => toRead(root, path)),
          desktop.reveal,
        ),
      ),
    OpenOutside: ({ path, place }) =>
      inFolder(place, (root) =>
        io(path, () => toRead(root, path)).pipe(
          // Where a link leads counts, not its name.
          Effect.filterOrFail(
            (real) => opensOutside(real) || isPage(real),
            () => new Rejected({ message: `${path} can’t be opened in another app.` }),
          ),
          Effect.flatMap(desktop.open),
        ),
      ),
    ReadWritten: Effect.fnUntraced(function* (of) {
      const path = yield* writtenPath(of)
      const content = yield* io(path, () => contentAt(path, () => toReadAnywhere(path)))
      if ('text' in content) return { path, text: content.text }
      if (content._tag === 'Missing') return yield* noLonger(path)
      return yield* new Rejected({ message: `${path}: ${content._tag === 'Image' ? 'Not a text file.' : content.why}` })
    }),
    RevealWritten: (of) => Effect.flatMap(locateWritten(of), desktop.reveal),
    OpenWritten: (of) =>
      locateWritten(of).pipe(
        Effect.filterOrFail(isPage, (real) => new Rejected({ message: `${real} is not a web page.` })),
        Effect.flatMap(desktop.open),
      ),
    ListFiles: ({ place }) =>
      inFolder(place, listFiles).pipe(
        Effect.map((files) => files.join('\0')),
        Effect.provideContext(context),
      ),
    WatchSearch: ({ folder, options, place, query }) =>
      inFolder(place, (root) => {
        const read = unhurried(Effect.result(search(root, folder, query, options)))
        return Effect.succeed(Stream.mapEffect(watch.changes(root), () => read))
      }).pipe(
        Stream.unwrap,
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        Stream.provideContext(context),
      ),
    FindReplaceable: ({ folder, options, place, query }) =>
      inFolder(place, (root) => findReplaceable(root, folder, query, options)).pipe(Effect.provideContext(context)),
    FindInText: ({ options, query, text }) => findInText(text, query, options),
    ReplaceInFiles: ({ files, place }) =>
      inFolder(place, (root) =>
        Effect.promise(() => replaceIn(root, files, (path, error) => rejected(path)(error).message)),
      ),
  })
})
