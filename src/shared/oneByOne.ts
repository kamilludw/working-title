import type { Item, ListLine, QueuedMessage } from './domain.ts'
import { isGoingOn, isOwnWords } from './limits.ts'
import { beginsTurn } from './transcript.ts'

const LINE = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/
const BOX = /^\[([ xX])\](?:\s+|$)/
/** How far in it begins. */
const indentOf = (text: string) => (/^[ \t]*/.exec(text)?.[0] ?? '').replaceAll('\t', '    ').length
/** Without that much of the blanks at its start. */
const outdented = (text: string, by: number) => ' '.repeat(Math.max(0, indentOf(text) - by)) + text.trimStart()

/**
 * The lines of the Markdown list that a message ends in, each as a message of its own: what stands before the list goes
 * in front, and what is further in stays with the line above it. Without those that are ticked. Null for fewer than two.
 */
export const linesIn = (message: string): ReadonlyArray<{ readonly line: string; readonly text: string }> | null => {
  const all = message.split(/\r\n|\r|\n/)
  const start = all.findIndex((text) => LINE.test(text))
  if (start < 0) return null
  const found: Array<{ readonly line: string; readonly isTicked: boolean; readonly rest: Array<string> }> = []
  /** Where the words of the line begin: what begins there or later is in it. */
  let within = 0
  for (const text of all.slice(start)) {
    const last = found.at(-1)
    const isIn = last !== undefined && (text.trim() === '' || indentOf(text) >= within)
    const [, , mark = '', gap = '', words = ''] = isIn ? [] : (LINE.exec(text) ?? [])
    if (mark !== '') {
      const box = BOX.exec(words)
      within = indentOf(text) + mark.length + Math.max(1, gap.length)
      found.push({ line: words.replace(BOX, '').trim(), isTicked: box !== null && box[1] !== ' ', rest: [] })
    } else if (last && (isIn || indentOf(text) > 0)) last.rest.push(outdented(text, within))
    else return null
  }
  const before = all.slice(0, start).join('\n').trim()
  const lines = found.flatMap(({ isTicked, line, rest }) => {
    const text = [line, ...rest].join('\n').trimEnd()
    return isTicked || line === '' ? [] : [{ line, text: before === '' ? text : `${before}\n\n${text}` }]
  })
  return lines.length < 2 ? null : lines
}

/** The message with the line of a list that the agent was at last. Null once that is done, or for anything else. */
export const openLineIn = (items: ReadonlyArray<Item>) => {
  const asked = items.findLast(
    (item) => beginsTurn(item) && item.content._tag === 'UserMessage' && !isGoingOn(item.content),
  )
  if (asked?.content._tag !== 'UserMessage' || !asked.content.list || asked.content.list.done) return null
  return { item: asked, content: asked.content, list: asked.content.list }
}

/** A message with a line of the app's: below it, but before the list that it ends in, as each of its lines goes alone. */
export const besideList = (message: string, line: string) => {
  const start = linesIn(message) === null ? -1 : message.search(new RegExp(LINE.source, 'm'))
  if (start < 0) return `${message}\n\n${line}`
  const before = message.slice(0, start).trimEnd()
  return `${before === '' ? '' : `${before}\n\n`}${line}\n\n${message.slice(start)}`
}

export type LineMark = 'done' | 'running' | 'failed'
/** The lines that went to the agent, in order, and how many there are with those that wait. */
export interface ListNow {
  readonly begun: ReadonlyArray<{ readonly line: string; readonly mark: LineMark }>
  readonly of: number
}

/** How far the user's list is. Null without one, or once they went on after all of it. */
export const listNow = (
  items: ReadonlyArray<Item>,
  queue: ReadonlyArray<QueuedMessage>,
  isActive: boolean,
): ListNow | null => {
  const asked = items.flatMap((item) =>
    beginsTurn(item) && item.content._tag === 'UserMessage' && !isGoingOn(item.content) ? [item.content] : [],
  )
  const newest = asked.findLastIndex(({ list }) => list)
  const waits = (id: ListLine['id'] | undefined) => queue.filter(({ list }) => list && list.id === id).length
  const last = asked[newest]?.list?.id
  const isLeft = waits(last) === 0 && asked.slice(newest + 1).some(isOwnWords)
  const id = last === undefined || isLeft ? queue.find(({ list }) => list)?.list?.id : last
  if (id === undefined) return null
  // One that was sent again counts once, as it went last.
  const begun = new Map<number, ListNow['begun'][number]>()
  for (const [index, { list }] of asked.entries()) {
    if (list?.id !== id) continue
    const isOn = isActive && index === asked.length - 1
    begun.set(list.at, { line: list.line, mark: list.done ? 'done' : isOn ? 'running' : 'failed' })
  }
  return { begun: [...begun.values()], of: begun.size + waits(id) }
}
