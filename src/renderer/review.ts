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
  /** Those lines as they were. */
  readonly quote: string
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

/** `path` as seen from `prefix`, both from the same top folder. */
export const seenFrom = (prefix: string, path: string) => {
  const folders = prefix.split('/').slice(0, -1)
  const parts = path.split('/')
  const different = folders.findIndex((folder, index) => folder !== parts[index])
  const shared = different === -1 ? folders.length : different
  return [...folders.slice(shared).map(() => '..'), ...parts.slice(shared)].join('/')
}

/** Longer quotes are cut: the agent has the file. */
const MAX_QUOTE = 6

/** The message for an agent that works in the folder `prefix`. */
export const toMessage = (comments: ReadonlyArray<ReviewComment>, prefix: string) =>
  [
    'Review comments:',
    ...comments
      .filter(isWritten)
      .toSorted((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1))
      .map(({ commit, line, path, quote, removed, text }) => {
        const quoted = quote.split('\n')
        const shown = quoted.length > MAX_QUOTE ? [...quoted.slice(0, MAX_QUOTE - 1), '…'] : quoted
        const range = quoted.length > 1 ? `${line}-${line + quoted.length - 1}` : line
        const body = [...shown.map((it) => `> ${it}`), ...text.trim().split('\n')]
        const where = `${removed ? ' (removed)' : ''}${commit === undefined ? '' : ` (in ${commit.slice(0, 7)})`}`
        return [`- ${seenFrom(prefix, path)}:${range}${where}`, ...body.map((it) => `  ${it}`)].join('\n')
      }),
  ].join('\n')

/** Puts something for the agent after what is already in the message box. */
export const addToDraft = (draft: string, text: string) =>
  draft.trim() === '' ? text : `${draft.trimEnd()}\n\n${text}`
