import type { Text } from '@codemirror/state'
import { inOrder, score } from '../fuzzy.ts'
import type { Shown } from '../openFile.ts'
import { nameOf } from './tabs.ts'

/** `path:12` is line 12 of `path`. A column or more lines after it are left out, and so is a `:` without a line yet. */
export const parseLocation = (text: string): { readonly path: string; readonly line: number | undefined } => {
  const [, path = text, line] = /^(.*?):(\d+)?(?:[:,–-]\d+)*[:,–-]?$/.exec(text.trim()) ?? []
  return { path: path.trim(), line: line === undefined ? undefined : Number(line) }
}

/**
 * Where the first match of a line in a list is now: in the line nearest to where it was that is the same, or else has it in
 * it, as a long one is cut.
 */
export const partShown = (doc: Text, line: number, { ranges, text }: Shown) => {
  const [from, to] = ranges[0] ?? [0, 0]
  const lead = text.startsWith('…') ? 1 : 0
  const wanted = text.slice(lead)
  const isWhole = (line: string, at: number) => line.slice(0, at).trim() === '' && at + wanted.length === line.length
  for (const isIt of [isWhole, () => true])
    for (let far = 0; far < Math.max(line, doc.lines); far++)
      for (const number of [line - far, line + far]) {
        if (number < 1 || number > doc.lines) continue
        const now = doc.line(number)
        const at = now.text.indexOf(wanted)
        if (at < 0 || !isIt(now.text, at)) continue
        const start = now.from + at - lead
        return { from: start + from, to: start + to }
      }
  return null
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
    const query = typed.toLowerCase().trim()
    if (query === '') return first
    const from = query.startsWith(last.query) ? last.matching : files.map((_, index) => index)
    const words = query.split(' ')
    const matching = from.filter((index) => {
      const text = small[index] ?? ''
      for (const word of words) {
        let at = -1
        for (const letter of word) {
          at = text.indexOf(letter, at + 1)
          if (at < 0) return false
        }
      }
      return true
    })
    last = { query, matching }
    const best: Array<{ readonly path: string; readonly points: number }> = []
    for (const index of matching) {
      const path = files[index] ?? ''
      const text = small[index] ?? ''
      const name = nameOf(text)
      const ofWord = (word: string) => {
        const inName = inOrder(word, name)
        return Math.max(inName === null ? 0 : inName + 100, inOrder(word, text) ?? 0)
      }
      const points = (score(query, text, ofWord) ?? 0) + (bonus.get(path) ?? 0)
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
