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
  /** Git's name for the whole file that has `quote` at `line`. Comments of an older version of the app have none. */
  readonly file?: string | null
  /** Those lines as they were. */
  readonly quote: string
  /** Whether the file no longer had those lines when it was last shown: then `line` is where they were. */
  readonly changed?: boolean
  /** Empty until something is typed. */
  readonly text: string
}

export const isWritten = ({ text }: ReviewComment) => text.trim() !== ''

/** Where the quoted lines are now, null when they are gone. Of several, the ones nearest to where they were. */
export const findQuote = (lines: ReadonlyArray<string>, { line, quote }: Pick<ReviewComment, 'line' | 'quote'>) => {
  const wanted = quote.split('\n')
  let best: number | null = null
  for (let at = 0; at + wanted.length <= lines.length; at++) {
    if (!wanted.every((text, index) => lines[at + index] === text)) continue
    if (best === null || Math.abs(at + 1 - line) < Math.abs(best - line)) best = at + 1
  }
  return best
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

/** Puts something for the agent after what is already in the message box, with room below for what the user has to say. */
export const addToDraft = (draft: string, text: string) =>
  `${draft.trim() === '' ? '' : `${draft.trimEnd()}\n\n`}${text.trimEnd()}\n\n`
