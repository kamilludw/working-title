import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export const look = (path: string) => lstat(path).catch(() => null)

interface Standing {
  readonly path: string
  readonly info: Stats
}
async function* filesIn(root: string, path: string): AsyncGenerator<Standing> {
  const info = await look(join(root, path))
  if (!info?.isDirectory()) return info === null ? undefined : yield { path, info }
  for (const name of await readdir(join(root, path))) yield* filesIn(root, `${path}/${name}`)
}
/** The files that writing one at `path` would replace: there, in a folder there, or in place of a folder above it. */
export async function* standingAt(root: string, path: string): AsyncGenerator<Standing> {
  // From the top, as a link to another folder would show what is there.
  for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
    const above = path.slice(0, end)
    const info = await look(join(root, above))
    if (info === null) return
    if (!info.isDirectory()) return yield { path: above, info }
  }
  yield* filesIn(root, path)
}
