import { mkdir, readdir, readlink, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { type Checkpoint, isReplaced, listIgnored, ownIndex, QUIET } from '../git/checkpoints.ts'
import { git } from '../git/git.ts'
import { look } from '../git/standing.ts'

const TIMEOUT = 60_000
const SECRETS = ['**/.env', '**/.env.*', '**/.envrc'].map((path) => `:(top,glob)${path}`)
/** What git ignores, but the code needs. */
const LIBRARIES = /(^|\/)(node_modules|\.venv)\/$/
/** What tools such as Vite and Babel keep in `node_modules`. Through a link they would write in the project. */
const CACHES = /^\.(cache|vite.*)$/

/**
 * Makes `node_modules` anew, with links to what is in it. Its own links are copied: those of a workspace then lead to
 * the packages next to it, not back to where it came from.
 */
const linkInto = async (from: string, to: string, isScope = false) => {
  await mkdir(to)
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (CACHES.test(entry.name)) continue
    const [there, here] = [join(from, entry.name), join(to, entry.name)]
    if (entry.isSymbolicLink()) await symlink(await readlink(there), here)
    else if (!isScope && entry.isDirectory() && entry.name.startsWith('@')) await linkInto(there, here, true)
    else await symlink(there, here)
  }
}

/** The folders with libraries in a repo. */
export const findLibraries = (root: string) =>
  Effect.map(listIgnored(root, {}), (ignored) =>
    ignored.flatMap((path) => (LIBRARIES.test(path) ? [path.slice(0, -1)] : [])),
  )

/** Gives the files of the repo at `root` that are in `to` its libraries too. */
export const linkLibraries = (root: string, libraries: ReadonlyArray<string>, to: string) =>
  Effect.promise(async () => {
    for (const path of libraries) {
      // A link in place of a folder above it could lead anywhere, also into the project.
      if ((await isReplaced(to, path)) || !(await look(join(to, dirname(path))))) continue
      if (path.endsWith('.venv')) await symlink(join(root, path), join(to, path))
      else await linkInto(join(root, path), join(to, path))
    }
  })

/** Writes the files of a checkpoint to the empty folder `to`, with the libraries as they are now, but no secrets. */
export const layOut = Effect.fnUntraced(function* (
  { commit, root }: Pick<Checkpoint, 'commit' | 'root'>,
  libraries: ReadonlyArray<string>,
  to: string,
) {
  // What Git LFS keeps elsewhere would be fetched.
  const env = { ...(yield* ownIndex(root)), GIT_LFS_SKIP_SMUDGE: '1' }
  const run = (...args: ReadonlyArray<string>) => git([...QUIET, ...args], { cwd: root, env, timeout: TIMEOUT })
  yield* run('read-tree', commit)
  yield* run('rm', '-rfq', '--cached', '--sparse', '--ignore-unmatch', '--', ...SECRETS)
  yield* run('checkout-index', '-a', '--ignore-skip-worktree-bits', `--prefix=${to}/`)
  yield* linkLibraries(root, libraries, to)
}, Effect.scoped)
