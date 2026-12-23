import { constants, existsSync } from 'node:fs'
import { cp, mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { git } from '../git/git.ts'

const LIST = '.worktreeinclude'
/** So that the paths fit on a command line. */
const BATCH = 500

const split = (output: string) => output.split('\0').filter((path) => path !== '')

/** Whether a pattern names this ignored folder, one around it or something inside. Others would make us read all of `node_modules`. */
export const reaches = (pattern: string, folder: string) => {
  const wanted = pattern.replace(/^\//, '').replace(/\/$/, '').split('/')
  const given = folder.replace(/\/$/, '').split('/')
  if (wanted.length === 1 && !pattern.startsWith('/')) return given.includes(wanted[0] ?? '')
  return given.slice(0, wanted.length).every((name, at) => /[*?[]/.test(wanted[at] ?? '') || wanted[at] === name)
}

/** Copies the files that git ignores and `.worktreeinclude` lists, with the syntax of `.gitignore`. Overwrites nothing. */
export const copyIncluded = Effect.fnUntraced(function* (from: string, to: string) {
  if (!existsSync(join(from, LIST))) return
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
  yield* Effect.tryPromise({
    try: async () => {
      const root = await realpath(to)
      for (const file of files) {
        const target = join(root, file)
        await mkdir(dirname(target), { recursive: true })
        // The new branch may have a link where this one has a folder.
        if (!`${await realpath(dirname(target))}${sep}`.startsWith(root + sep)) continue
        // A clone takes no time or room where the disk supports it.
        await cp(join(from, file), target, { force: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
      }
    },
    catch: (error) => new Rejected({ message: String(error) }),
  })
})
