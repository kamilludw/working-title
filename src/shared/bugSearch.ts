import type { BugFind, ItemContent, ItemStatus } from './domain.ts'

type BugSearch = Extract<ItemContent, { _tag: 'BugSearch' }>

/** The find as its card says it, without the changes. */
export const bugText = ({ line, should, why }: BugFind) =>
  [`Found a bug in what changed: ${line}`, `Should be: ${should}`, `Because: ${why}`].join('\n')

export const bugSearchLine = ({ find, why }: Pick<BugSearch, 'find' | 'why'>, status: ItemStatus) => {
  if (find) return `Found a bug in what changed: ${find.line}`
  if (status === 'running') return 'Looking for a bug in what changed…'
  if (status === 'completed') return 'Looked for a bug in what changed, nothing proven.'
  return `Stopped looking for a bug in what changed.${why === undefined ? '' : ` ${why}`}`
}
