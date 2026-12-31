import type { Deed, Item, ItemId } from '../shared/domain.ts'
import { countsOf } from '../shared/sent.ts'
import { fromHome } from './files/tabs.ts'

interface Link {
  readonly text: string
  readonly about: string
  /** The step to go to, or the line about what a subagent did. */
  readonly at: ItemId
}
/** Like “deleted `next` and `old` on the server”. */
export interface Also {
  readonly before: string
  readonly links: ReadonlyArray<Link>
  readonly after: string
}

/** More are only counted. */
const MOST = 3
interface Words {
  readonly before: string
  readonly after?: string
  /** In place of `before`, for a count. */
  readonly counting?: string
  readonly many: string
}
const wordsFor = (deed: Deed, isOne: boolean): Words => {
  if (deed._tag === 'Wrote') return { before: deed.deleted ? 'deleted' : 'wrote', many: ' files elsewhere' }
  switch (deed.how) {
    case 'forced':
      return { before: 'force-pushed', many: '' }
    case 'deleted':
      return { before: 'deleted', after: 'on the server', many: '' }
    case 'tag':
      return { before: isOne ? 'pushed tag' : 'pushed tags', counting: 'pushed', many: ' tags' }
    case 'branch':
      return { before: 'pushed to', many: ' branches' }
  }
}
const ORDER = ['forced', 'deleted', 'branch', 'tag', 'wrote', 'removed'] as const
const kindOf = (deed: Deed) => (deed._tag === 'Pushed' ? deed.how : deed.deleted ? 'removed' : 'wrote')

/**
 * What these say that was done and no diff shows. `top`: of the checkout that the diff is of now, whose own files it
 * shows since the chat went there.
 */
export const alsoIn = (items: ReadonlyArray<Item>, top: string): ReadonlyArray<Also> => {
  const isIn = (path: string) => top !== '' && path.startsWith(`${top}/`)
  // The newest of each push, and what came of a file last.
  const newest = new Map<string, { readonly deed: Deed; readonly at: ItemId }>()
  for (const { content, id } of items) {
    if (content._tag !== 'Did') continue
    const { deed, step } = content
    if (deed._tag === 'Wrote' && !deed.ignored && isIn(deed.path)) continue
    const key = deed._tag === 'Wrote' ? deed.path : `${deed.how} ${deed.ref}`
    newest.delete(key)
    newest.set(key, { deed, at: step ?? id })
  }
  const deeds = [...newest.values()]
  const named = ORDER.flatMap((kind): ReadonlyArray<Also> => {
    const those = deeds.filter(({ deed }) => kindOf(deed) === kind)
    const [first] = those
    const last = those.at(-1)
    if (!first || !last) return []
    const { after = '', before, counting = before, many } = wordsFor(first.deed, those.length === 1)
    const links = those.map(({ at, deed }): Link => {
      if (deed._tag === 'Pushed') return { text: deed.ref, about: deed.ref, at }
      const { path } = deed
      return { text: isIn(path) ? path.slice(top.length + 1) : fromHome(path), about: path, at }
    })
    if (links.length <= MOST) return [{ before, links, after }]
    const about = links.map(({ about }) => about).join('\n')
    return [{ before: counting, links: [{ text: `${links.length}${many}`, about, at: last.at }], after }]
  })
  const sent = items.flatMap(({ content, id }) => (content._tag === 'Sent' ? [{ ...content, id }] : []))
  const counts = countsOf(sent).map(
    ({ newest, text }): Also => ({ before: '', links: [{ text, about: '', at: newest.id }], after: '' }),
  )
  return [...named, ...counts]
}

const wordsOf = ({ after, before, links }: Also) =>
  [before, links.map(({ text }) => text).join(', '), after].filter(Boolean).join(' ')
export const alsoText = (all: ReadonlyArray<Also>) => all.map(wordsOf).join(', ')
