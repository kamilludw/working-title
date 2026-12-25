import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Exec } from '../Exec.ts'
import { isFromFork } from '../worktrees/head.ts'
import { isExecutable, toolFolders } from './known.ts'

/** The nearest one that a project itself asks for. npm also puts those there that only a package of it needs. */
const findPrettier = async (root: string, file: string) => {
  for (const folder of toolFolders(root, file)) {
    const [program, project] = [join(folder, 'prettier'), dirname(dirname(folder))]
    if (!(await isExecutable(program))) continue
    const about = await readFile(join(project, 'package.json'), 'utf8').catch(() => '')
    return /"prettier"\s*:/.test(about) ? { program, project } : null
  }
  return null
}

/**
 * The text as the project's own Prettier writes it. Null without one, for a file it doesn't know, or where a stranger's
 * code would run.
 */
export const prettied = Effect.fn('language.prettied')(function* (
  root: string,
  file: string,
  text: string,
  timeout: number,
) {
  if (yield* Effect.promise(() => isFromFork(root))) return null
  const found = yield* Effect.promise(() => findPrettier(root, file))
  if (!found) return null
  // From its project's folder: only there it looks for `.prettierignore`.
  const options = { cwd: found.project, input: text, timeout }
  const exec = yield* Exec
  const { code, stderr, stdout } = yield* exec
    .run(found.program, ['--stdin-filepath', join(root, file)], options)
    .pipe(Effect.mapError(({ message }) => new Rejected({ message: message.replace(found.program, 'Prettier') })))
  // Such as Go, in a project of both.
  if (stderr.includes('No parser could be inferred')) return null
  if (code !== 0) {
    const [why = ''] = stderr.split('\n')
    return yield* new Rejected({
      message: `Prettier: ${why.replace(/^\[error\] /, '').replace(`${root}/`, '') || 'failed.'}`,
    })
  }
  // The file's own line endings come back when it is written.
  return text.includes('\r') ? stdout : stdout.replaceAll('\r\n', '\n')
})
