import { dirname } from 'node:path/posix'
import { Effect } from 'effect'
import { git } from '../git/git.ts'

const NAMES = ['AGENTS.md', 'CLAUDE.md']
const MOST = 30
/** A path goes among the app's own words, where a project's file must not say anything else. */
const isPlain = (path: string) => /^[\w@.+/-]+$/.test(path)
const depthOf = (path: string) => path.split('/').length

/**
 * Tells an agent of the folders below that have instructions of their own, empty when there are none. Codex never looks
 * there, and Claude only when it opens a file with its own tool, not with a command. Not for a stranger's code.
 */
export const nestedInstructions = Effect.fnUntraced(function* (cwd: string) {
  const listed = yield* git(['ls-files', '-z', '--', ...NAMES.map((name) => `:(glob)*/**/${name}`)], {
    cwd,
    timeout: 3_000,
  }).pipe(Effect.orElseSucceed(() => ''))
  const files = new Map<string, string>()
  // In the order of the alphabet, so AGENTS.md comes first and is the one that Codex would take.
  // Those in `.claude` belong to the folder above it.
  for (const path of listed.split('\0'))
    if (isPlain(path) && !/(^|\/)\.claude\//.test(path) && !files.has(dirname(path))) files.set(dirname(path), path)
  const paths = [...files.values()].sort((a, b) => depthOf(a) - depthOf(b))
  if (paths.length === 0) return ''
  const others = paths.length > MOST ? ', and others: look for an AGENTS.md in the folder you work in' : ''
  return `These folders of the project have instructions of their own. Before you change anything in one, or below it, read its file: ${paths.slice(0, MOST).join(', ')}${others}.`
})
