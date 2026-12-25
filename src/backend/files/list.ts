import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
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
  return found
    .sort((a, b) => Number(b.isFolder) - Number(a.isFolder) || byName.compare(a.name, b.name))
    .map(
      ({ isFolder, name }): FolderEntry => ({
        name,
        kind: isFolder ? 'folder' : 'file',
        ignored: ignored.has(`./${name}`),
      }),
    )
})

const MAX_WALKED = 50_000

/** Nearest first, so that a folder with too many files still gives the likely ones. */
const walk = async (root: string) => {
  const files: Array<string> = []
  const folders = ['']
  for (const folder of folders) {
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = folder === '' ? entry.name : `${folder}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && entry.name !== 'node_modules') folders.push(path)
      } else if (!HIDDEN.has(entry.name)) files.push(path)
    }
    if (files.length >= MAX_WALKED || folders.length >= MAX_WALKED) break
  }
  return files.slice(0, MAX_WALKED)
}

/** Every file below `root` that git doesn't ignore. Outside a repository, every file, up to a limit. */
export const listFiles = Effect.fn('files.list')(function* (root: string) {
  const options = { cwd: root }
  const known = yield* tryGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], options)
  if (known.code !== 0) return yield* Effect.promise(() => walk(root))
  const deleted = new Set((yield* git(['ls-files', '-z', '--deleted'], options)).split('\0'))
  // A file with a merge conflict is listed more than once, and a repository in this one ends with a slash.
  return [...new Set(known.stdout.split('\0'))].filter((path) => !deleted.has(path) && !path.endsWith('/'))
})
