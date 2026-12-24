import { Effect } from 'effect'
import { applyChanges } from '../../shared/edits.ts'
import { Rejected } from '../../shared/rejected.ts'
import { matcherFor, replaceableIn } from '../../shared/replace.ts'
import type { FileChanges, ReplaceableFiles, ReplaceResult, SearchOptions } from '../../shared/rpc/files.ts'
import { readContent, saveText } from './files.ts'
import { search } from './search.ts'

/** What the search finds, exactly, with the version of each file it was found in. */
export const findReplaceable = Effect.fn('files.findReplaceable')(function* (
  root: string,
  query: string,
  options: SearchOptions,
) {
  const { capped, matches } = yield* search(root, query, options)
  const matcher = yield* Effect.try({
    try: () => matcherFor(query, options),
    catch: (error) => new Rejected({ message: (error as Error).message }),
  })
  const files = yield* Effect.forEach(
    Map.groupBy(matches, ({ path }) => path),
    ([path, matches]) =>
      Effect.promise(async () => {
        const content = await readContent(root, path).catch(() => null)
        if (content?._tag !== 'Text') return null
        // Only where git found something: it stops when an expression takes too long, and we can't.
        const lines = new Set(matches.map(({ line }) => line))
        return { path, version: content.version, matches: replaceableIn(content.text, matcher, lines) }
      }),
    { concurrency: 8 },
  )
  return { files: files.filter((file) => file !== null && file.matches.length > 0), capped } as ReplaceableFiles
})

/** Changes each file that is still as it was. The others stay as they are. */
export const replaceIn = async (
  root: string,
  files: ReadonlyArray<FileChanges>,
  whyNot: (path: string, error: unknown) => string,
): Promise<ReplaceResult> => {
  const done: Array<ReplaceResult['done'][number]> = []
  const refused: Array<ReplaceResult['refused'][number]> = []
  for (const { changes, path, version } of files) {
    try {
      const content = await readContent(root, path)
      const isSame = content._tag === 'Text' && content.version === version
      const result = isSame ? await saveText(root, path, applyChanges(content.text, changes), version) : null
      if (result?._tag === 'Saved') done.push({ path, version: result.version })
      else refused.push({ path, why: `${path} has changed since.` })
    } catch (error) {
      refused.push({ path, why: whyNot(path, error) })
    }
  }
  return { done, refused }
}
