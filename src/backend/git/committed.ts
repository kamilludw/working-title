import { Effect } from 'effect'
import type { Commit } from '../../shared/rpc/git.ts'
import { contentOf } from '../files/content.ts'
import { MAX_FILE_SIZE } from './changes.ts'
import { fileIn } from './diff.ts'
import { tryGit } from './git.ts'

/**
 * Reads again and again what a commit, by default the last one, has for a file, as the editor would show it. Null when
 * that is no text, or nothing: a new or ignored file, or a folder without git.
 */
export const makeCommittedReader = (folder: string, path: string, commit: Commit | 'HEAD' = 'HEAD') => {
  let last: { readonly blob: string; readonly text: string | null } | null = null
  return Effect.gen(function* () {
    yield* fileIn(folder, path)
    const { stdout } = yield* tryGit(['ls-tree', '-z', '-l', commit, '--', path], {
      cwd: folder,
      env: { GIT_LITERAL_PATHSPECS: '1' },
    })
    // Of a link, git only has where it points to.
    const [, blob, size] = /^100\d+ blob (\w+) +(\d+)\t/.exec(stdout) ?? []
    if (blob === undefined || Number(size) > MAX_FILE_SIZE) return null
    if (last?.blob === blob) return last.text
    // Byte for byte: read as UTF-8, other text would have � in it, which “Put back” would write.
    const { code, stdout: raw } = yield* tryGit(['cat-file', 'blob', blob], { cwd: folder, encoding: 'latin1' })
    const content = code === 0 ? contentOf(path, Buffer.from(raw, 'latin1')) : null
    last = { blob, text: content?._tag === 'Text' ? content.text : null }
    return last.text
  })
}
