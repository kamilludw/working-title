import { constants, existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, matchesGlob, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { findRoot } from '../git/changes.ts'
import { onlyWhole } from '../git/checkpoints.ts'
import { git } from '../git/git.ts'
import { cloneFolders } from './clone.ts'
import { gitDirOf } from './head.ts'

const LIST = '.worktreeinclude'
/** So that the paths fit on a command line. */
const BATCH = 500

const split = (output: string) => output.split('\0').filter((path) => path !== '')

/** Whether a pattern names this ignored folder, one around it or something inside. Others would make us read all of `node_modules`. */
export const reaches = (pattern: string, folder: string) => {
  const wanted = pattern.replace(/\/$/, '').split('/')
  // As in `.gitignore`, a name alone counts at any depth.
  if (wanted.length === 1) wanted.unshift('**')
  return meets(wanted[0] === '' ? wanted.slice(1) : wanted, folder.replace(/\/$/, '').split('/'))
}
const meets = ([name, ...names]: ReadonlyArray<string>, [folder, ...folders]: ReadonlyArray<string>): boolean => {
  if (name === undefined || folder === undefined) return true
  if (name !== '**') return matchesGlob(folder, name) && meets(names, folders)
  return names.length === 0 || [folder, ...folders].some((_, at, all) => meets(names, all.slice(at)))
}

/** A link is copied as it is. Overwrites nothing. A clone takes no time or room where the disk supports it. */
const copyFile = (from: string, to: string) =>
  attempt(async () => {
    await mkdir(dirname(to), { recursive: true })
    await cp(from, to, { force: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
  })
// As a whole: what is stopped in the middle of a file would leave half of it.
const attempt = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (error) => new Rejected({ message: String(error) }) }))

/** Whether a new file there would be in `root`. The new branch may have a link where this one has a folder. */
const isInside = async (root: string, path: string) => {
  let parent = dirname(path)
  while (!existsSync(parent)) parent = dirname(parent)
  return `${await realpath(parent)}${sep}`.startsWith(root + sep)
}

/**
 * Copies the files that git ignores and the repo's `.worktreeinclude` lists, with the syntax of `.gitignore`. Overwrites
 * nothing. A new folder that is listed as a whole comes as a whole, or not at all when this is stopped. Answers with the
 * virtualenvs that it left out: their programs have the path of the old folder in them, whose code they would run.
 */
export const copyIncluded = Effect.fnUntraced(function* (folder: string, to: string) {
  // A project may be a folder further down, but a worktree is always of the whole repo.
  const from = (yield* findRoot(folder))?.root
  if (from === undefined || !existsSync(join(from, LIST))) return []
  const text = yield* Effect.promise(() => readFile(join(from, LIST), 'utf8'))
  const patterns = text.split('\n').flatMap((line) => (/^\s*(#|!|$)/.test(line) ? [] : [line.trim()]))
  const ignored = split(
    yield* git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: from }),
  )
  const reached = ignored.filter((path) => !path.endsWith('/') || patterns.some((pattern) => reaches(pattern, path)))
  const listed = Effect.fnUntraced(function* (...how: ReadonlyArray<string>) {
    const found: Array<string> = []
    for (let at = 0; at < reached.length; at += BATCH) {
      const args = ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${LIST}`, ...how, '--']
      const paths = reached.slice(at, at + BATCH)
      found.push(...split(yield* git(['--literal-pathspecs', ...args, ...paths], { cwd: from })))
    }
    return found
  })
  const all = yield* listed()
  const virtualenvs = all.filter((file) => file.endsWith('/pyvenv.cfg')).map((file) => dirname(file))
  const files = all.filter(
    // One with a slash is another checkout inside this one. A copy would share its state with the original.
    (file) => !file.endsWith('/') && !virtualenvs.some((folder) => file.startsWith(`${folder}/`)),
  )
  const left = [...all.filter((file) => file.endsWith('/')), ...virtualenvs.map((folder) => `${folder}/`)]
  const root = yield* attempt(() => realpath(to))
  // Git lists a folder too when only some of it is ignored, and the rest is not to come along.
  const ignoredWhole = onlyWhole(ignored).filter((path) => path.endsWith('/'))
  const whole = onlyWhole(yield* listed('--directory')).filter(
    (folder) =>
      folder.endsWith('/') &&
      ignoredWhole.some((other) => folder.startsWith(other)) &&
      !left.some((other) => other.startsWith(folder)) &&
      !existsSync(join(root, folder)),
  )

  const copyAll = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
    for (const file of files)
      if (yield* attempt(() => isInside(root, join(root, file)))) yield* copyFile(join(from, file), join(root, file))
  })
  const bring = Effect.gen(function* () {
    // Beside what git keeps of the worktree: on the same disk, and nothing that is seen or committed.
    const aside = yield* Effect.acquireRelease(
      attempt(async () => mkdtemp(join(await gitDirOf(root), 'hearthside-copy-'))),
      (path) => Effect.ignore(attempt(() => rm(path, { recursive: true, force: true }))),
    )
    const copies = whole.map((folder, at) => ({ folder, from: join(from, folder), to: join(aside, `${at}`) }))
    const cloned = yield* cloneFolders(copies)
    for (const [at, { folder, to }] of copies.entries()) {
      const own = files.filter((file) => file.startsWith(folder))
      if (!cloned[at]) {
        yield* attempt(() => rm(to, { recursive: true, force: true }))
        for (const file of own) yield* copyFile(join(from, file), join(to, file.slice(folder.length)))
      }
      const target = join(root, folder)
      const move = attempt(async () => {
        if (!(await isInside(root, target))) return
        await mkdir(dirname(target), { recursive: true })
        await rename(to, target)
      })
      // Made meanwhile by somebody else, or read-only, say.
      yield* Effect.catch(move, () => copyAll(own))
    }
  }).pipe(Effect.scoped)
  if (whole.length > 0) yield* bring
  yield* copyAll(files.filter((file) => !whole.some((folder) => file.startsWith(folder))))
  return virtualenvs
})
