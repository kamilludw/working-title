import type { Deed, Item, ItemContent } from './domain.ts'

export type Pushed = Extract<Deed, { _tag: 'Pushed' }>
export type Wrote = Extract<Deed, { _tag: 'Wrote' }>
type Did = Extract<ItemContent, { _tag: 'Did' }>

const aboutOf = (deed: Deed) => (deed._tag === 'Wrote' ? deed.path : deed.ref)
/** Whether that is the last that these say of the same file or ref: an agent saves one file many times. */
export const saysAlready = (items: ReadonlyArray<Item>, deed: Deed) => {
  const known = items.findLast(
    ({ content }) =>
      content._tag === 'Did' && content.deed._tag === deed._tag && aboutOf(content.deed) === aboutOf(deed),
  )?.content
  return known?._tag === 'Did' && JSON.stringify(known.deed) === JSON.stringify(deed)
}

/** The files that these say were written outside the checkout at `top`, of which there are no copies. */
export const writtenOutside = (items: ReadonlyArray<Item>, top: string): ReadonlyArray<string> => {
  const paths = items.flatMap(({ content }) =>
    content._tag === 'Did' && content.deed._tag === 'Wrote' ? [content.deed.path] : [],
  )
  return [...new Set(paths)].filter((path) => !path.startsWith(`${top}/`))
}

/** Whether the step itself says it, right there in the chat. */
export const isInStep = ({ deed, step }: Did) => deed._tag === 'Wrote' && step !== undefined

const deedText = (deed: Deed) => {
  if (deed._tag === 'Wrote') return `${deed.deleted ? 'deleted' : 'wrote'} ${deed.path}`
  switch (deed.how) {
    case 'forced':
      return `force-pushed ${deed.ref}`
    case 'deleted':
      return `deleted ${deed.ref} on the server`
    case 'tag':
      return `pushed tag ${deed.ref}`
    case 'branch':
      return `pushed to ${deed.ref}`
  }
}
/** In a chat, where only a subagent's has no step. */
export const didText = ({ deed, step }: Did) => `${step === undefined ? 'a subagent ' : ''}${deedText(deed)}`
