import type { Item, ItemId } from '../shared/domain.ts'
import { partsOf } from './ownText.ts'

/** What Markdown writes differently from how it looks. Without it, the same text is found in both. */
const LEFT_OUT = /[\s*_`~#]/
const lettersOf = (text: string) => text.toLowerCase().replace(/[\s*_`~#]+/g, '')

const textOf = ({ content }: Item): string => {
  switch (content._tag) {
    case 'Command':
    case 'Check':
      return `${content.command}\n${content.output}`
    case 'Tool':
      return `${content.name}\n${content.input}\n${content.output}`
    case 'FileChange':
      return content.changes.map(({ diff, kind, path }) => `${kind} ${path}\n${diff}`).join('\n')
    case 'Plan':
      return content.steps.map(({ text }) => text).join('\n')
    case 'Subagent':
      return [content.name, content.prompt, ...content.steps, content.result].join('\n')
    case 'Answers':
      return content.answers.map(({ answer, question }) => `${question}\n${answer ?? ''}`).join('\n')
    case 'FilesRestored':
      return content.to ?? ''
    case 'UserMessage':
      // Without the language of a block, which isn't shown.
      return content.by === undefined
        ? partsOf(content.text)
            .map((part) => (part._tag === 'Text' ? part.text : part.code))
            .join('\n')
        : content.text
    default:
      return content.text
  }
}
/** Items never change, only get replaced. */
const known = new WeakMap<Item, string>()
const searchable = (item: Item) => {
  const text = known.get(item) ?? lettersOf(textOf(item))
  known.set(item, text)
  return text
}

const placesIn = (text: string, wanted: string) => {
  const places: Array<number> = []
  if (wanted === '') return places
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) places.push(at)
  return places
}

export interface Match {
  readonly item: ItemId
  /** Which of the matches in that item. */
  readonly nth: number
}
export const matchesIn = (items: ReadonlyArray<Item>, query: string): ReadonlyArray<Match> => {
  const wanted = lettersOf(query)
  return items.flatMap((item) => placesIn(searchable(item), wanted).map((_, nth) => ({ item: item.id, nth })))
}

/** Where a query is on the page. As often as `matchesIn` finds it, or the wrong one would be marked. */
export const rangesIn = (element: Element, query: string): ReadonlyArray<Range> => {
  const wanted = lettersOf(query)
  const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, (node) =>
    node.parentElement?.closest('time, [data-repeated]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  )
  let text = ''
  const places: Array<readonly [Text, number]> = []
  while (nodes.nextNode()) {
    const node = nodes.currentNode as Text
    for (let at = 0; at < node.data.length; at++) {
      const letter = node.data.charAt(at)
      if (LEFT_OUT.test(letter)) continue
      // Some letters are two in lower case, and then no longer one place each.
      text += letter.toLowerCase().charAt(0)
      places.push([node, at])
    }
  }
  return placesIn(text, wanted).flatMap((at) => {
    const [first, last] = [places[at], places[at + wanted.length - 1]]
    if (!first || !last) return []
    const range = new Range()
    range.setStart(...first)
    range.setEnd(last[0], last[1] + 1)
    return [range]
  })
}
