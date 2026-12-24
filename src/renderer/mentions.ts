import type { Range } from '../shared/placeholders.ts'
import { score } from './fuzzy.ts'

export interface Mention {
  /** Where its `@` is. */
  readonly from: number
  readonly query: string
}

/** The `@file` that is being typed at the caret, if any. The one in an e-mail address is something else. */
export const mentionAt = (text: string, caret: number): Mention | null => {
  const query = /(?:^|[\s([{"'`])@([^\s@]*)$/.exec(text.slice(0, caret))?.[1]
  return query === undefined ? null : { from: caret - query.length - 1, query }
}

/** Puts files in place of a part of the text, as plain paths: both agents understand those. */
export const putFiles = (text: string, { from, to }: Range, paths: ReadonlyArray<string>) => {
  const start = text.slice(0, from).replace(/[^\s([{"'`]$/, '$& ')
  const before = `${start}${paths.map((path) => (/\s/.test(path) ? `"${path}"` : path)).join(' ')} `
  return { text: before + text.slice(to).replace(/^ /, ''), caret: before.length }
}
/** Puts a file where it was mentioned. */
export const mentionFile = (text: string, { from, query }: Mention, path: string) =>
  putFiles(text, { from, to: from + 1 + query.length }, [path])

/** The best `limit` files for a query, best first. What the file itself is called counts for more than its folders. */
export const filesMatching = (files: ReadonlyArray<string>, query: string, limit: number): ReadonlyArray<string> => {
  if (query === '') return files.slice(0, limit)
  // No sorting of everything: this runs on each key, and one letter matches nearly every file.
  const found: Array<{ readonly file: string; readonly points: number }> = []
  for (const file of files) {
    const whole = score(query, file)
    if (whole === null) continue
    const name = score(query, file.slice(file.lastIndexOf('/') + 1))
    const points = name === null ? whole : Math.max(whole, name + 1_000)
    if (found.length === limit && points <= (found.at(-1)?.points ?? 0)) continue
    const at = found.findIndex((other) => other.points < points)
    found.splice(at < 0 ? found.length : at, 0, { file, points })
    if (found.length > limit) found.pop()
  }
  return found.map(({ file }) => file)
}
