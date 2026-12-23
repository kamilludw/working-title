import { score } from '../fuzzy.ts'
import { nameOf } from './tabs.ts'

/** `path:12` is line 12 of `path`. A column or the end of a range after it is left out, and so is a `:` without a line yet. */
export const parseLocation = (text: string): { readonly path: string; readonly line: number | undefined } => {
  const [, path = text, line] = /^(.*?):(\d+)?(?:[:-]\d+)?:?$/.exec(text.trim()) ?? []
  return { path: path.trim(), line: line === undefined ? undefined : Number(line) }
}

/**
 * The best `limit` of `files` for what the user typed, best first. A match in the name of a file counts for more than one
 * in its folders, and what was open recently for more than the rest.
 */
export const makeFinder = (files: ReadonlyArray<string>, recent: ReadonlyArray<string>, limit = 50) => {
  const known = new Set(files)
  const bonus = new Map(recent.filter((path) => known.has(path)).map((path, index) => [path, 200 - index]))
  const first = [...new Set([...bonus.keys(), ...files.slice(0, limit)])].slice(0, limit)
  const small = files.map((path) => path.toLowerCase())
  /** What matched the query before: a longer one can only match some of those. */
  let last = { query: '', matching: files.map((_, index) => index) }

  return (typed: string): ReadonlyArray<string> => {
    const query = typed.toLowerCase().replaceAll(' ', '')
    if (query === '') return first
    const from = query.startsWith(last.query) ? last.matching : files.map((_, index) => index)
    const matching = from.filter((index) => {
      const text = small[index] ?? ''
      let at = -1
      for (const letter of query) {
        at = text.indexOf(letter, at + 1)
        if (at < 0) return false
      }
      return true
    })
    last = { query, matching }
    const best: Array<{ readonly path: string; readonly points: number }> = []
    for (const index of matching) {
      const path = files[index] ?? ''
      const inName = score(query, nameOf(path))
      const points = Math.max(inName === null ? 0 : inName + 100, score(query, path) ?? 0) + (bonus.get(path) ?? 0)
      const worst = best[limit - 1]
      if (worst && worst.points >= points) continue
      // By hand: sorting tens of thousands for the few that are shown takes longer than all the rest.
      let at = best.length
      while (at > 0 && (best[at - 1]?.points ?? 0) < points) at--
      best.splice(at, 0, { path, points })
      if (best.length > limit) best.pop()
    }
    return best.map(({ path }) => path)
  }
}
