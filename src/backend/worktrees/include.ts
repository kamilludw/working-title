import { constants, existsSync } from 'node:fs'
import { cp, mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, join, matchesGlob, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { findRoot } from '../git/changes.ts'
import { git } from '../git/git.ts'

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

/**
 * Copies the files that git ignores and the repo's `.worktreeinclude` lists, with the syntax of `.gitignore`. Overwrites
 * nothing. Answers with the virtualenvs that it left out: their programs have the path of the old folder in them, whose
 * code they would run.
 */
export const copyIncluded = Effect.fnUntraced(function* (folder: string, to: string) {
  // A project may be a folder further down, but a worktree is always of the whole repo.
  const from = (yield* findRoot(folder))?.root
  if (from === undefined || !existsSync(join(from, LIST))) return []
  const text = yield* Effect.promise(() => readFile(join(from, LIST), 'utf8'))
  const patterns = text.split('\n').flatMap((line) => (/^\s*(#|!|$)/.test(line) ? [] : [line.trim()]))
  const ignored = split(
    yield* git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: from }),
  ).filter((path) => !path.endsWith('/') || patterns.some((pattern) => reaches(pattern, path)))
  const files: Array<string> = []
  for (let at = 0; at < ignored.length; at += BATCH)
    files.push(
      ...split(
        yield* git(
          [
            '--literal-pathspecs',
            'ls-files',
            '-z',
            '--others',
            '--ignored',
            `--exclude-from=${LIST}`,
            '--',
            ...ignored.slice(at, at + BATCH),
          ],
          { cwd: from },
        ),
      ),
    )
  const virtualenvs = files.filter((file) => file.endsWith('/pyvenv.cfg')).map((file) => dirname(file))
  yield* Effect.tryPromise({
    try: async () => {
      const root = await realpath(to)
      for (const file of files) {
        // Another checkout inside this one. A copy would share its state with the original.
        if (file.endsWith('/')) continue
        if (virtualenvs.some((folder) => file.startsWith(`${folder}/`))) continue
        const target = join(root, file)
        let parent = dirname(target)
        while (!existsSync(parent)) parent = dirname(parent)
        // The new branch may have a link where this one has a folder.
        if (!`${await realpath(parent)}${sep}`.startsWith(root + sep)) continue
        await mkdir(dirname(target), { recursive: true })
        // A clone takes no time or room where the disk supports it.
        await cp(join(from, file), target, { force: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
      }
    },
    catch: (error) => new Rejected({ message: String(error) }),
  })
  return virtualenvs
})
