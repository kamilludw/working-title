import { seenFrom } from '../shared/paths.ts'
import type { LineComment } from '../shared/pullRequest.ts'
import type { Comparison } from '../shared/rpc/git.ts'

/** What the user says about lines of a changed file. */
export interface ReviewComment {
  readonly id: string
  /** Relative to the top folder of the repo. Empty for something that isn't there. */
  readonly path: string
  /** Set when it is about what a commit did, and not about the files as they are. */
  readonly commit?: string
  /** The list of changes it was made in. */
  readonly madeOn?: Comparison['_tag']
  /** Set when it is about lines that are gone: `line` and `quote` are of the file as it was before. */
  readonly removed?: true
  /** The first line, counted from 1. */
  readonly line: number
  /**
   * Git's name for the whole file that has `quote` at `line`. None once that can be another place than the user meant,
   * and in comments of an older version of the app.
   */
  readonly file?: string | null
  /** Whether that file has `quote` only once. */
  readonly isOnly?: boolean
  /** Those lines as they were. */
  readonly quote: string
  /** Set when nobody knows which line of the file it is about: `line` says nothing then. */
  readonly whole?: true
  /** Set when it is what a reviewer found: who that was, and which decision of the user's it is, see `decisionsAtom`. */
  readonly found?: { readonly by: string; readonly card: string; readonly key: string }
  /** Whether the file no longer had those lines when it was last shown: then `line` is where they were. */
  readonly changed?: boolean
  /** Empty until something is typed. */
  readonly text: string
}

export const isWritten = ({ text }: ReviewComment) => text.trim() !== ''

const placesOf = (lines: ReadonlyArray<string>, wanted: ReadonlyArray<string>) =>
  lines.flatMap((_, at) => (wanted.every((text, index) => lines[at + index] === text) ? [at + 1] : []))
/** Where these lines are, null when they are nowhere. Of several places, the one nearest to `line`. */
export const findNearest = (lines: ReadonlyArray<string>, wanted: ReadonlyArray<string>, line: number) =>
  placesOf(lines, wanted).reduce<number | null>(
    (best, at) => (best === null || Math.abs(at - line) < Math.abs(best - line) ? at : best),
    null,
  )
/** Where the quoted lines are now, null when they are gone. */
export const findQuote = (lines: ReadonlyArray<string>, { line, quote }: Pick<ReviewComment, 'line' | 'quote'>) =>
  findNearest(lines, quote.split('\n'), line)

/** Where a comment is once its file is `lines`, which git calls `file`: null when the file is gone. */
export const follow = (comment: ReviewComment, lines: ReadonlyArray<string>, file: string | null) => {
  const found = findQuote(lines, comment)
  const known = { file: comment.file ?? null, isOnly: comment.isOnly ?? false }
  const changed = found === null && !comment.removed
  if (found === null || file === null) return { line: comment.line, ...known, changed }
  const isOnly = placesOf(lines, comment.quote.split('\n')).length === 1
  if (file === known.file) return { line: found, file, isOnly, changed }
  const isSame = known.isOnly && isOnly
  return { line: found, file: isSame ? file : null, isOnly: isSame, changed }
}

/** Longer quotes are cut: the agent has the file. */
const MAX_QUOTE = 6
export const cutQuote = (quote: string) => {
  const lines = quote.split('\n')
  return lines.length > MAX_QUOTE ? [...lines.slice(0, MAX_QUOTE - 1), '…'] : lines
}

/**
 * Those that can go with a review of the branch's pull request: what was said where all of it is shown. Not what an
 * agent said, as they go out in the user's name.
 */
export const forPullRequest = (comments: ReadonlyArray<ReviewComment>) =>
  comments.filter((it) => isWritten(it) && !it.found && it.madeOn === 'SinceBase' && it.commit === undefined)
export const toLineComment = ({ file, line, path, quote, removed, text }: ReviewComment): LineComment => ({
  ...{ line, path, quote, text: text.trim() },
  file: file ?? null,
  removed: removed === true,
})

/** What comes after the path of a file to say where in it. */
export const whereIn = (
  { changed, removed, whole }: Pick<ReviewComment, 'changed' | 'removed' | 'whole'>,
  first: number,
  last = first,
) => {
  if (whole) return ''
  const range = first === last ? `${first}` : `${first}-${last}`
  if (changed) return ` (was line${first === last ? '' : 's'} ${range}, changed since)`
  return `:${range}${removed ? ' (removed)' : ''}`
}

/** Which lines it is about, for an agent that works in the folder `prefix`. */
export const placeOfLines = (comment: Omit<ReviewComment, 'id' | 'text'>, prefix: string) => {
  const { commit, line, path, quote } = comment
  const what = commit === undefined ? '' : ` (in ${commit.slice(0, 7)})`
  return `${seenFrom(prefix, path)}${whereIn(comment, line, line + quote.split('\n').length - 1)}${what}`
}

/** An agent takes only so much on the side, and a line of a built file can be all of it. */
const MAX_LINE = 200
/** Whether a text has a `placeOfLines` as a whole: `a.ts:4` is also in `src/a.ts:4`, `a.ts:41` and `a.ts:4-9`. */
const names = (text: string, place: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_./@-])${RegExp.escape(place)}(?!\\d|-\\d| \\((?:removed|in [\\da-f]{7})\\))`, 'u').test(
    text,
  )
/** A question with the lines that it names, by their `placeOfLines`. */
export const withLines = (question: string, lines: Readonly<Record<string, string>>) => {
  const named = Object.entries(lines).filter(([place]) => names(question, place))
  const quotes = named.map(([place, quote]) => {
    const cut = cutQuote(quote).map((it) => (it.length > MAX_LINE ? `${it.slice(0, MAX_LINE).toWellFormed()}…` : it))
    return [`${place}:`, ...cut.map((it) => `> ${it}`)].join('\n')
  })
  return [question, ...quotes].join('\n\n')
}

const listed = (comments: ReadonlyArray<ReviewComment>, prefix: string) =>
  comments
    .toSorted((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))
    .map((comment) => {
      const { found, quote, text } = comment
      // Those of an agent can be about no line.
      const code = found && quote === '' ? [] : cutQuote(quote).map((it) => `> ${it}`)
      const body = [...code, ...text.trim().split('\n')]
      const [first, ...others] = comment.path === '' ? body : [placeOfLines(comment, prefix), ...body]
      return [`- ${first}`, ...others.map((it) => `  ${it}`)].join('\n')
    })

/** The message for an agent that works in the folder `prefix`: what the user says, then what each reviewer found. */
export const toMessage = (comments: ReadonlyArray<ReviewComment>, prefix: string) => {
  const written = comments.filter(isWritten)
  return [...new Set([undefined, ...written.map(({ found }) => found?.by)])]
    .flatMap((by) => {
      const list = listed(
        written.filter(({ found }) => found?.by === by),
        prefix,
      )
      const title =
        by === undefined
          ? 'Review comments:'
          : `${by} found these. Fix the ones you are sure of; say which you left, and why.`
      return list.length > 0 ? [[title, ...list].join('\n')] : []
    })
    .join('\n\n')
}

/** What the user answers to, for the message box. */
export const asQuote = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n')

/**
 * Puts something for the agent after what is already in the message box, with room below for what the user has to say.
 * `end` goes below all of it, once.
 */
export const addToDraft = (draft: string, text: string, end = '') => {
  const before = draft.replace(end, '').trimEnd()
  return `${[before, text.trimEnd(), end].filter((part) => part.trim() !== '').join('\n\n')}\n\n`
}
