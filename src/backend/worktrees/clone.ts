import { Effect } from 'effect'
import { Exec } from '../Exec.ts'

/** Node has no call that clones a folder, and what macOS brings along can only be reached this way. */
const SCRIPT = `ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'uint32']])
function run(paths) {
  const said = []
  for (let at = 0; at < paths.length; at += 2) said.push($.clonefile(paths[at], paths[at + 1], 0))
  return said.join(' ')
}`
const TIMEOUT = 5 * 60_000

/**
 * Clones folders with all that is in them, which takes a second or two however many files there are, and no room. Says of
 * each whether that worked: not to another disk, on one without clones, or where there is something already.
 */
export const cloneFolders = Effect.fnUntraced(function* (
  folders: ReadonlyArray<{ readonly from: string; readonly to: string }>,
) {
  if (folders.length === 0) return []
  const { run } = yield* Exec
  const paths = folders.flatMap(({ from, to }) => [from, to])
  const said = yield* run('osascript', ['-l', 'JavaScript', '-e', SCRIPT, ...paths], {
    cwd: '/',
    timeout: TIMEOUT,
  }).pipe(
    Effect.map(({ stdout }) => stdout.trim().split(' ')),
    Effect.catch((error) => Effect.as(Effect.logWarning('folders not cloned', error), [])),
  )
  return folders.map((_, at) => said[at] === '0')
})
