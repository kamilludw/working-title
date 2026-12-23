/** A path in some output, and the line it names, if any. `at` and `length` cover both. */
export interface PathMatch {
  readonly path: string
  readonly line: number | undefined
  readonly at: number
  readonly length: number
}

/** `path:12`, `path:12:5` and `path(12,5)`. Nothing within a web address. */
const PATH =
  /(?<![\w/:.@~-])(?:file:\/\/(?=\/))?((?:~?\/)?(?:[\w.@+$[\]-]+\/)*[\w.@+$[\]-]*[\w\]])(?::(\d+)(?::\d+)?|\((\d+),\d+\))?/g

/** What could be a path: a word needs a slash or a line for that. */
export const pathsIn = (text: string): ReadonlyArray<PathMatch> =>
  [...text.matchAll(PATH)].flatMap((match) => {
    const [all, path = '', ...lines] = match
    const line = lines.find((number) => number !== undefined)
    if (line === undefined && !path.includes('/')) return []
    return [{ path, line: line === undefined ? undefined : Number(line), at: match.index, length: all.length }]
  })

/** As Markdown. The fence is longer than any in the text. */
export const inCodeBlock = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text.replace(/\s+$/, '')}\n${fence}\n`
}
