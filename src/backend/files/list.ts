import type { Dirent } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { FolderEntry } from '../../shared/rpc/files.ts'
import { git, tryGit } from '../git/git.ts'
import { toRead } from './paths.ts'

const HIDDEN = new Set(['.git', '.DS_Store'])
const byName = new Intl.Collator('en', { numeric: true })

const isFolder = async (parent: string, entry: Dirent) => {
  if (!entry.isSymbolicLink()) return entry.isDirectory()
  // A link to nothing is shown as a file.
  return stat(join(parent, entry.name)).then(
    (target) => target.isDirectory(),
    () => false,
  )
}

/** What is in a folder of `root`: folders first, by name. */
export const listFolder = Effect.fnUntraced(function* (root: string, path: string) {
  const { folder, found } = yield* Effect.tryPromise({
    try: async () => {
      const folder = await toRead(root, path)
      const entries = (await readdir(folder, { withFileTypes: true })).filter(({ name }) => !HIDDEN.has(name))
      return {
        folder,
        found: await Promise.all(
          entries.map(async (entry) => ({ name: entry.name, isFolder: await isFolder(folder, entry) })),
        ),
      }
    },
    catch: (error) => error,
  })
  // `./`: a name that starts with a colon would be a pattern.
  // `safe.bareRepository`: a folder can look like a repository itself, whose config runs programs.
  const { stdout } = yield* tryGit(['-c', 'safe.bareRepository=explicit', 'check-ignore', '-z', '--stdin'], {
    cwd: folder,
    input: found.map(({ name }) => `./${name}`).join('\0'),
  }).pipe(
    // Git can't start in a folder that went in between. Then that is what went wrong.
    Effect.tapError(() => Effect.tryPromise({ try: () => stat(folder), catch: (error) => error })),
  )
  const ignored = new Set(stdout.split('\0'))
  // On a Mac, git writes an accent as one with its letter, however the disk does. What is open is known by its path, so
  // the tree says it as `listFiles` does: as git where `root` is in a repository, otherwise as the disk.
  const asGit =
    found.some(({ name }) => name !== name.normalize()) &&
    (yield* tryGit(['rev-parse', '--is-inside-work-tree'], { cwd: root })).stdout.trim() === 'true'
  return found
    .sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || byName.compare(a.name, b.name))
    .map(
      ({ isFolder, name }): FolderEntry => ({
        name: asGit ? name.normalize() : name,
        kind: isFolder ? 'folder' : 'file',
        ignored: ignored.has(`./${name}`),
      }),
    )
})

const MAX_WALKED = 50_000

/** A repository with nothing in it, by which git says what is ignored in a folder that has none. */
const emptyRepository = Effect.acquireRelease(
  Effect.tryPromise(async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hearthside-git-'))
    for (const name of ['objects', 'refs']) await mkdir(join(folder, name))
    await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/main\n')
    return folder
  }),
  (folder) => Effect.promise(() => rm(folder, { recursive: true, force: true })),
)

/** Every file and folder in `folders`, up to a limit. */
const entriesIn = async (root: string, folders: ReadonlyArray<string>) => {
  const found: Array<{ readonly path: string; readonly isFolder: boolean }> = []
  for (const folder of folders) {
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const [path, isFolder] = [folder === '' ? entry.name : `${folder}/${entry.name}`, entry.isDirectory()]
      if (!HIDDEN.has(entry.name) && !(isFolder && entry.name === 'node_modules')) found.push({ path, isFolder })
    }
    if (found.length >= MAX_WALKED) break
  }
  return found
}

/**
 * Nearest first, so that a folder with too many files still gives the likely ones. Git is asked at each depth, before
 * looking into folders that it ignores.
 */
const walk = Effect.fnUntraced(function* (root: string) {
  // On a full disk git then refuses, and nothing counts as ignored.
  const repository = yield* emptyRepository.pipe(Effect.orElseSucceed(() => '/dev/null'))
  const files: Array<string> = []
  let folders = ['']
  while (folders.length > 0 && files.length < MAX_WALKED) {
    const found = yield* Effect.promise(() => entriesIn(root, folders))
    const ignored = yield* tryGit([`--git-dir=${repository}`, '--work-tree=.', 'check-ignore', '-z', '--stdin'], {
      cwd: root,
      // `./`: a name that starts with a colon would be a pattern.
      input: found.map(({ path }) => `./${path}`).join('\0'),
    }).pipe(
      Effect.map(({ stdout }) => new Set(stdout.split('\0'))),
      // Rather too many than none.
      Effect.orElseSucceed(() => new Set<string>()),
    )
    const kept = found.filter(({ path }) => !ignored.has(`./${path}`))
    files.push(...kept.filter(({ isFolder }) => !isFolder).map(({ path }) => path))
    folders = kept.filter(({ isFolder }) => isFolder).map(({ path }) => path)
  }
  return files.slice(0, MAX_WALKED)
}, Effect.scoped)

/** Every file below `root` that git doesn't ignore, outside a repository up to a limit. */
export const listFiles = Effect.fn('files.list')(function* (root: string) {
  const options = { cwd: root }
  const known = yield* tryGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], options)
  if (known.code !== 0) return yield* walk(root)
  const deleted = new Set((yield* git(['ls-files', '-z', '--deleted'], options)).split('\0'))
  // A file with a merge conflict is listed more than once, and a repository in this one ends with a slash.
  return [...new Set(known.stdout.split('\0'))].filter((path) => !deleted.has(path) && !path.endsWith('/'))
})
