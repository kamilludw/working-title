import { Effect } from 'effect'
import { applyChanges } from '../../shared/edits.ts'
import { MAX_MATCHES, matcherFor, replaceableIn } from '../../shared/replace.ts'
import type {
  FileChanges,
  ReplaceableFiles,
  ReplaceResult,
  SearchFolder,
  SearchOptions,
} from '../../shared/rpc/files.ts'
import { isDiskFull, readContent, saveText } from './files.ts'
import { search } from './search.ts'
import { makeTimed } from './timed.ts'

/** Finds in one text after another. */
const makeFinder = (query: string, options: SearchOptions) => {
  const timed = makeTimed()
  return (text: string, only: ReadonlySet<number> | null) =>
    timed(() => replaceableIn(text, matcherFor(query, options), only))
}

/** In a text that isn't on disk. */
export const findInText = (text: string, query: string, options: SearchOptions) =>
  makeFinder(query, options)(text, null)

/** What the search finds, exactly, with the version of each file it was found in. */
export const findReplaceable = Effect.fn('files.findReplaceable')(function* (
  root: string,
  folder: SearchFolder,
  query: string,
  options: SearchOptions,
) {
  const { capped, matches } = yield* search(root, folder, query, options)
  const find = makeFinder(query, options)
  const files: Array<ReplaceableFiles['files'][number]> = []
  const skipped: Array<ReplaceableFiles['skipped'][number]> = []
  let left = MAX_MATCHES
  for (const [path, lines] of Map.groupBy(matches, ({ path }) => path)) {
    const skip = (why: string) => skipped.push({ path, why: `${path}: ${why}` })
    const content = yield* Effect.promise(() =>
      readContent(root, path).catch((error: Error) => ({ _tag: 'Unreadable', why: error.message }) as const),
    )
    if (content._tag === 'Unreadable' || content._tag === 'ReadOnly') skip(content.why)
    if (content._tag !== 'Text') continue
    const found = (yield* find(content.text, new Set(lines.map(({ line }) => line)))).slice(0, left)
    if (found.length > 0) files.push({ path, version: content.version, matches: found })
    else skip('Its matches can’t be replaced.')
    left -= found.length
    if (left === 0) break
  }
  return { files, skipped, capped: capped || left === 0 } satisfies ReplaceableFiles
})

/** Changes each file that is still as it was. The others stay as they are, as do all after the disk is full. */
export const replaceIn = async (
  root: string,
  files: ReadonlyArray<FileChanges>,
  whyNot: (path: string, error: unknown) => string,
): Promise<ReplaceResult> => {
  const done: Array<ReplaceResult['done'][number]> = []
  const refused: Array<ReplaceResult['refused'][number]> = []
  let full: unknown = null
  for (const { changes, path, version } of files) {
    try {
      if (full) throw full
      const content = await readContent(root, path)
      const isSame = content._tag === 'Text' && content.version === version
      const result = isSame ? await saveText(root, path, applyChanges(content.text, changes), version) : null
      if (result?._tag === 'Saved') done.push({ path, version: result.version, writeNumber: result.writeNumber })
      else refused.push({ path, why: `${path} has changed since.` })
    } catch (error) {
      if (isDiskFull(error)) full = error
      refused.push({ path, why: whyNot(path, error) })
    }
  }
  return { done, refused }
}
