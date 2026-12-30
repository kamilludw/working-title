import { seenFrom } from '../shared/paths.ts'
import type { LineComment } from '../shared/pullRequest.ts'
import type { Comparison } from '../shared/rpc/git.ts'

/** What the user says about lines of a changed file. */
export interface ReviewComment {
  readonly id: string
  /** Relative to the top folder of the repo. */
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
  /** Whether the file no longer had those lines when it was last shown: then `line` is where they were. */
  readonly changed?: boolean
  /** Empty until something is typed. */
  readonly text: string
}

export const isWritten = ({ text }: ReviewComment) => text.trim() !== ''

const placesOf = (lines: ReadonlyArray<string>, quote: string) => {
  const wanted = quote.split('\n')
  return lines.flatMap((_, at) => (wanted.every((text, index) => lines[at + index] === text) ? [at + 1] : []))
}
/** Where the quoted lines are now, null when they are gone. Of several, the ones nearest to where they were. */
export const findQuote = (lines: ReadonlyArray<string>, { line, quote }: Pick<ReviewComment, 'line' | 'quote'>) =>
  placesOf(lines, quote).reduce<number | null>(
    (best, at) => (best === null || Math.abs(at - line) < Math.abs(best - line) ? at : best),
    null,
  )

/** Where a comment is once its file is `lines`, which git calls `file`: null when the file is gone. */
export const follow = (comment: ReviewComment, lines: ReadonlyArray<string>, file: string | null) => {
  const found = findQuote(lines, comment)
  const known = { file: comment.file ?? null, isOnly: comment.isOnly ?? false }
  const changed = found === null && !comment.removed
  if (found === null || file === null) return { line: comment.line, ...known, changed }
  const isOnly = placesOf(lines, comment.quote).length === 1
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

/** Those that can go with a review of the branch's pull request: what was said where all of it is shown. */
export const forPullRequest = (comments: ReadonlyArray<ReviewComment>) =>
  comments.filter((it) => isWritten(it) && it.madeOn === 'SinceBase' && it.commit === undefined)
export const toLineComment = ({ file, line, path, quote, removed, text }: ReviewComment): LineComment => ({
  ...{ line, path, quote, text: text.trim() },
  file: file ?? null,
  removed: removed === true,
})

/** What comes after the path of a file to say where in it. */
export const whereIn = ({ changed, removed }: ReviewComment, first: number, last = first) => {
  const range = first === last ? `${first}` : `${first}-${last}`
  if (changed) return ` (was line${first === last ? '' : 's'} ${range}, changed since)`
  return `:${range}${removed ? ' (removed)' : ''}`
}

/** The message for an agent that works in the folder `prefix`. */
export const toMessage = (comments: ReadonlyArray<ReviewComment>, prefix: string) =>
  [
    'Review comments:',
    ...comments
      .filter(isWritten)
      .toSorted((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))
      .map((comment) => {
        const { commit, line, path, quote, text } = comment
        const body = [...cutQuote(quote).map((it) => `> ${it}`), ...text.trim().split('\n')]
        const where = whereIn(comment, line, line + quote.split('\n').length - 1)
        const what = commit === undefined ? '' : ` (in ${commit.slice(0, 7)})`
        return [`- ${seenFrom(prefix, path)}${where}${what}`, ...body.map((it) => `  ${it}`)].join('\n')
      }),
  ].join('\n')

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
