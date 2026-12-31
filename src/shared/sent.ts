import type { ItemContent } from './domain.ts'

export type Sent = Extract<ItemContent, { _tag: 'Sent' }>

const NAMES: Readonly<Record<Sent['what'], readonly [string, string]>> = {
  issue: ['issue', 'issues'],
  'pull request': ['pull request', 'pull requests'],
  comment: ['comment', 'comments'],
  message: ['Slack message', 'Slack messages'],
  ticket: ['ticket', 'tickets'],
}
export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** What it is, for in front of where it is: “Edited comment on”. */
export const kindOf = ({ how, on, what }: Sent) =>
  capital([how, NAMES[what][0], what === 'comment' && on !== undefined && 'on'].filter(Boolean).join(' '))
export const labelOf = (sent: Sent) => [kindOf(sent), sent.on].filter(Boolean).join(' ')

/** To read without opening it. */
export const firstWords = ({ text, title }: Sent) => title ?? text.trim().split('\n', 1)[0] ?? ''

/** How many there are of each kind. */
export const countsOf = <A extends Sent>(all: ReadonlyArray<A>) =>
  Object.entries(NAMES).flatMap(([what, [one, many]]) => {
    const those = all.filter((it) => it.what === what)
    const newest = those.at(-1)
    return newest ? [{ text: `${those.length} ${those.length === 1 ? one : many}`, newest }] : []
  })

/** Like “wrote 3 issues, 2 comments”. */
export const wroteOf = (all: ReadonlyArray<Sent>) =>
  (['wrote', 'edited'] as const)
    .flatMap((did) => {
      const those = all.filter(({ how }) => (how === 'edited') === (did === 'edited'))
      const counts = countsOf(those)
      return counts.length === 0 ? [] : [`${did} ${counts.map(({ text }) => text).join(', ')}`]
    })
    .join(', ')
