import { didText } from '../shared/did.ts'
import { type Item, type ItemId, lineInstead } from '../shared/domain.ts'
import { nowText, splitRows } from '../shared/examples.ts'
import { type Finding, findingsIn, placeOf } from '../shared/findings.ts'
import { sleptText } from '../shared/obstacleText.ts'
import { printed } from '../shared/printed.ts'
import { fold, wordsIn } from '../shared/search.ts'
import { reviewedText, thrownAwayText } from '../shared/transcript.ts'
import { drawnText } from './drawnText.ts'
import { nameOf } from './files/tabs.ts'
import { partsOf } from './ownText.ts'
import { isSilent } from './rows.ts'

/** What Markdown writes differently from how it looks. Without it, the same text is found in both. */
const LEFT_OUT = /[\s*_`~#]/
const lettersOf = (text: string) => fold(text).replace(/[\s*_`~#]+/g, '')

/** What the card has of them, in its order, without what it repeats of the user's words. */
const rowsOf = (findings: ReadonlyArray<Finding>) =>
  findings
    .map((it) => (it.asked ? it.summary : `${placeOf({ ...it, file: nameOf(it.file) })} ${it.summary}`))
    .join('\n')

const textOf = ({ content, status }: Item): string => {
  switch (content._tag) {
    case 'Command':
      return [content.says ?? '', printed(`${content.command}\n${content.output}`)].join('\n')
    case 'Check':
      return printed(`${content.command}\n${content.output}`)
    case 'Tool':
      return printed(`${content.name}\n${content.input}\n${content.output}`)
    case 'FileChange':
      return content.changes.map(({ diff, kind, path }) => `${kind} ${path}\n${diff}`).join('\n')
    case 'Plan':
      return content.steps.map(({ text }) => text).join('\n')
    case 'Subagent':
      return [content.name, content.prompt, printed(content.steps.join('\n')), drawnText(content.result)].join('\n')
    case 'Workflow':
      return [
        content.name,
        content.error ?? '',
        ...content.phases.flatMap(({ done, failed, name, running, stopped }) => [
          name ?? '',
          ...failed.map(({ name, why }) => `${name}\n${why}`),
          ...running.map(({ name, now = '' }) => `${name}\n${now}`),
          done.join(', '),
          stopped.join(', '),
        ]),
      ].join('\n')
    case 'Answers':
      return content.answers.map(({ answer, question }) => `${question}\n${answer ?? ''}`).join('\n')
    case 'Findings':
      return rowsOf(content.findings)
    case 'LeftOut':
      return content.lines.map(drawnText).join('\n')
    case 'Examples': {
      const { changed, same } = splitRows(content.rows)
      return [
        ...changed.map((row) => [row.label, row.before, nowText(row)]),
        ...same.map((row) => [row.label, row.before]),
      ]
        .flat()
        .join('\n')
    }
    case 'BugSearch':
      return content.find ? [content.find.line, content.find.should, content.find.why].join('\n') : ''
    case 'Reviewed':
      return reviewedText(content, status)
    case 'Slept':
      return sleptText(content)
    case 'Sent':
      return [content.on, content.title, content.text, content.url].filter(Boolean).join('\n')
    case 'Did':
      return didText(content)
    case 'ThrownAway':
      return thrownAwayText(content)
    case 'FilesRestored':
      return content.to ?? ''
    case 'Merged':
      return `Merged from the fork with ${content.with}`
    case 'UserMessage':
      // Without the language of a block, which isn't shown.
      return lineInstead(content, status) === null
        ? partsOf(content.text)
            .map((part) => (part._tag === 'Text' ? part.text : part.code))
            .join('\n')
        : printed(content.text)
    case 'AgentMessage': {
      const told = findingsIn(content.text)
      if (!told?.findings) return drawnText(content.text)
      return [drawnText(told.before), rowsOf(told.findings), drawnText(told.after)].join('\n')
    }
    case 'Proposal':
    case 'Reasoning':
      return drawnText(content.text)
    case 'Notice':
      return content.summary ? `${content.text}\n${drawnText(content.summary.text)}` : content.text
  }
}
/** Items never change, only get replaced. */
const known = new WeakMap<Item, string>()
const searchable = (item: Item) => {
  const text = known.get(item) ?? (isSilent(item) ? '' : lettersOf(textOf(item)))
  known.set(item, text)
  return text
}

function* placesIn(text: string, wanted: string) {
  if (wanted === '') return
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) yield at
}

export interface Match {
  readonly item: ItemId
  /** Which of the matches in that item. */
  readonly nth: number
}
export interface Finder {
  readonly query: string
  readonly lookIn: (items: ReadonlyArray<Item>) => {
    readonly count: number
    readonly matchAt: (index: number) => Match | null
  }
}
/** What to look for in an item that a search in all chats found: all that was typed, or else the longest word it has. */
export const termFor = (item: Item, query: string): string | null => {
  const words = wordsIn(query).toSorted((a, b) => b.length - a.length)
  const isThere = (term: string) => lettersOf(term) !== '' && searchable(item).includes(lettersOf(term))
  return [query, ...words].find(isThere) ?? null
}

/** Which of the places of a term in an item is meant: the one that `rest`, the end of its text, begins with. */
export const nthOf = (item: Item, term: string, rest: string) => {
  const from = searchable(item).length - lettersOf(printed(rest)).length
  let nth = 0
  for (const at of placesIn(searchable(item), lettersOf(term))) {
    if (at >= from) break
    nth++
  }
  return nth
}

/** Only counts: one letter can be in a long chat millions of times. Looks in an item once, as a chat changes often. */
export const finderFor = (query: string): Finder => {
  const wanted = lettersOf(query)
  const counts = new WeakMap<Item, number>()
  const countIn = (item: Item) => {
    let count = counts.get(item)
    if (count === undefined) {
      count = 0
      for (const _ of placesIn(searchable(item), wanted)) count++
      counts.set(item, count)
    }
    return count
  }
  return {
    query,
    lookIn: (items) => ({
      count: wanted === '' ? 0 : items.reduce((sum, item) => sum + countIn(item), 0),
      matchAt: (index) => {
        let nth = index
        for (const item of items) {
          if (nth < countIn(item)) return { item: item.id, nth }
          nth -= countIn(item)
        }
        return null
      },
    }),
  }
}

/** Where a query is on the page. As often as `finderFor` finds it, or the wrong one would be marked. */
export const rangesIn = (element: Element, query: string): ReadonlyArray<Range> => {
  const wanted = lettersOf(query)
  const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, (node) =>
    // Of a formula only its source counts, which is there too but not shown.
    node.parentElement?.closest('time, [data-repeated], semantics > :not(annotation)')
      ? NodeFilter.FILTER_REJECT
      : NodeFilter.FILTER_ACCEPT,
  )
  let text = ''
  const places: Array<readonly [Text, number]> = []
  while (nodes.nextNode()) {
    const node = nodes.currentNode as Text
    for (let at = 0; at < node.data.length; at++) {
      const letter = node.data.charAt(at)
      if (LEFT_OUT.test(letter)) continue
      // Some letters are two in lower case, and then no longer one place each. An accent of its own is none.
      const plain = (letter < '\u0080' ? letter.toLowerCase() : fold(letter)).charAt(0)
      if (plain === '') continue
      text += plain
      places.push([node, at])
    }
  }
  return [...placesIn(text, wanted)].flatMap((at) => {
    const [first, last] = [places[at], places[at + wanted.length - 1]]
    if (!first || !last) return []
    const range = new Range()
    const [start, end] = [first, last].map(([node]) => node.parentElement?.closest('math'))
    start ? range.setStartBefore(start) : range.setStart(...first)
    end ? range.setEndAfter(end) : range.setEnd(last[0], last[1] + 1)
    return [range]
  })
}
