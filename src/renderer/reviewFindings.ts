import { askedText, countOf, type Finding, OUTCOMES } from '../shared/findings.ts'
import { findNearest, type ReviewComment } from './review.ts'

/** What the user made of a finding. */
export type Decision = 'fix' | 'dismissed'
/** By `keyOf`, for one card. */
export type Decisions = Readonly<Record<string, Decision>>

const keyAfter = (at: number, times: number) => (times === 0 ? `${at}` : `${at} ${times}`)
/** What a decision is kept by. Another one each time that Claude says what became of the finding. */
export const keyOf = (findings: ReadonlyArray<Finding>, at: number) => keyAfter(at, findings[at]?.outcome?.times ?? 0)

const STATES = { fix: 'to fix', dismissed: 'dismissed' } as const
export const stateOf = (findings: ReadonlyArray<Finding>, decisions: Decisions, at: number) => {
  const decision = decisions[keyOf(findings, at)]
  if (decision) return STATES[decision]
  const { is, times } = findings[at]?.outcome ?? { is: 'skipped', times: 0 }
  if (is !== 'skipped') return OUTCOMES[is]
  const before = Array.from({ length: times }, (_, times) => decisions[keyAfter(at, times)])
  return before.findLast((it) => it !== undefined) === 'dismissed' ? 'dismissed' : 'open'
}
export type State = ReturnType<typeof stateOf>
const ORDER: ReadonlyArray<State> = ['fixed', 'needs no change', 'to fix', 'dismissed', 'open']

/** The places of those that wait for a decision. */
export const openIn = (findings: ReadonlyArray<Finding>, decisions: Decisions) =>
  findings.flatMap((_, at) => (stateOf(findings, decisions, at) === 'open' ? [at] : []))
export const nextOpen = (findings: ReadonlyArray<Finding>, decisions: Decisions, after: number) =>
  openIn(findings, decisions).find((at) => at > after) ?? null

/** Like “3 to fix, 1 dismissed”, or how many there are before anything is decided. */
export const titleOf = (findings: ReadonlyArray<Finding>, decisions: Decisions) => {
  const states = findings.map((_, at) => stateOf(findings, decisions, at))
  if (states.every((state) => state === 'open')) return countOf(findings)
  return ORDER.flatMap((state) => {
    const count = states.filter((it) => it === state).length
    return count > 0 ? [`${count} ${count > 1 ? state.replace('needs', 'need') : state}`] : []
  }).join(', ')
}

/** Lines of the file as it is, or of what it was when they are `removed`. */
export type FoundAt = Pick<ReviewComment, 'line' | 'quote' | 'removed'>

/** The lines in a changed file that a finding is about: agents get the number wrong, and the indentation. */
export const spotOf = (
  { code, line }: Pick<Finding, 'code' | 'line'>,
  before: string | null,
  after: string | null,
): FoundAt | null => {
  const wanted = code
    .replace(/^(?:[ \t]*\n)+|\s+$/g, '')
    .split('\n')
    .map((it) => it.trim())
  const isQuoted = wanted.some((it) => it !== '')
  const look = (text: string | null, removed: boolean): FoundAt | null => {
    if (text === null) return null
    const lines = text.split(/\r\n?|\n/)
    const at = isQuoted
      ? findNearest(
          lines.map((it) => it.trim()),
          wanted,
          line ?? 1,
        )
      : line !== null && line <= lines.length
        ? line
        : null
    if (at === null) return null
    const quote = lines.slice(at - 1, at - 1 + wanted.length).join('\n')
    return { line: at, quote, ...(removed && { removed: true as const }) }
  }
  return look(after, false) ?? (isQuoted || after === null ? look(before, true) : null)
}

const flat = (path: string) => {
  const parts: Array<string> = []
  for (const part of path.split('/'))
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else if (part !== '.' && part !== '') parts.push(part)
  return parts.join('/')
}
/**
 * What its file can be, seen from the top of the repo, the likeliest first. The agent works in `folder`, which is
 * `prefix` in the repo, but git names files from the top.
 */
export const pathsFor = (file: string, prefix: string, folder: string): ReadonlyArray<string> => {
  if (file === '') return ['']
  if (!file.startsWith('/')) return [...new Set([flat(`${prefix}${file}`), flat(file)])]
  const top =
    prefix !== '' && `${folder}/`.endsWith(`/${prefix}`) ? `${folder}/`.slice(0, -prefix.length) : `${folder}/`
  return [file.startsWith(top) ? flat(file.slice(top.length)) : file]
}

/** What is said of a finding that is to be fixed. `isListed`: its file is among the changes, so its lines were looked for. */
export const commentOf = (
  { asked, code, failure, line, summary }: Finding,
  { isListed, path, spot }: { readonly path: string; readonly spot: FoundAt | null; readonly isListed: boolean },
): Omit<ReviewComment, 'id'> => {
  const missing = asked ? askedText(asked).replace(/^./, (first) => first.toUpperCase()) : ''
  const text = [missing, summary, failure].filter((it) => it !== '').join('\n')
  if (spot) return { path, ...spot, text }
  const quote = code.trim() === '' ? '' : code.replace(/\s+$/, '')
  if (line === null || (isListed && quote === '')) return { path, line: line ?? 1, quote, whole: true, text }
  return { path, line, quote, ...(isListed && { changed: true }), text }
}
