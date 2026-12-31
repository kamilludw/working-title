import type { Item, ItemId } from '../shared/domain.ts'
import { isLookBack } from '../shared/earlierChats.ts'
import { nowText } from '../shared/examples.ts'
import { printed } from '../shared/printed.ts'
import { COMPANY, counts, type Figure, figuresIn, isRare, isSame, type Place } from './figures.ts'

/** The line that a command or a tool printed, where a number of an answer comes from. */
export interface Source {
  readonly item: Item
  /** What was run: a command, or a tool with its input. */
  readonly ran: string
  /** The line, or what is around the number in a long one, and the number in it. */
  readonly shown: string
  readonly number: Place
  readonly isCut: { readonly before: boolean; readonly after: boolean }
  /** What was printed from `shown` on. */
  readonly rest: string
}

/** What somebody wrote in it, and what came back. */
const sidesOf = (item: Item): { readonly written: string; readonly output: string | null; readonly ran: string } => {
  const { content, status } = item
  // Until it is over, what it prints can still be of what is written meanwhile.
  const told = (output: string) => (status === 'running' ? null : output)
  switch (content._tag) {
    case 'Command':
      return {
        written: `${content.says ?? ''}\n${content.command}`,
        output: told(content.output),
        ran: `$ ${content.command}`,
      }
    case 'Check':
      return { written: content.command, output: told(content.output), ran: `$ ${content.command}` }
    case 'Tool':
      // Of another chat: what its agent said is no proof.
      if (isLookBack(content)) return { written: content.output, output: null, ran: '' }
      return { written: content.input, output: told(content.output), ran: `${content.name}\n${content.input}`.trim() }
    // The agent only chose what to run: the values are what the app measured.
    case 'Examples':
      return {
        written: content.rows.map(({ label }) => label).join('\n'),
        output: content.rows.map((row) => `${row.before} → ${nowText(row)}`).join('\n'),
        ran: 'Before and now',
      }
    case 'UserMessage':
      if (content.ran)
        return { written: content.ran.command, output: told(content.text), ran: `$ ${content.ran.command}` }
      return { written: content.text, output: null, ran: '' }
    case 'AgentMessage':
    case 'Proposal':
      return { written: content.text, output: null, ran: '' }
    case 'FileChange':
      return { written: content.changes.map(({ diff }) => diff).join('\n'), output: null, ran: '' }
    // What it thinks only gets into an output by what it writes.
    case 'Reasoning':
      return { written: '', output: null, ran: '' }
    default:
      return { written: JSON.stringify(content), output: null, ran: '' }
  }
}

/** Longer than this, only what is near the number is looked at. */
const LONG_LINE = 4_000
const SHOWN = 200
/** An output can have a common number hundreds of thousands of times. */
const MOST_LINES = 20_000

/** Whether the lines are numbered, as `cat -n` does and agents read files: then it only says which line it is. */
const isLineNumber = (
  output: string,
  from: number,
  to: number,
  line: string,
  { end, start, value }: Figure & Place,
) => {
  if (line.slice(0, start).trim() !== '' || !/^[\t→]/.test(line.slice(end))) return false
  const isOf = (text: string, number: number) => new RegExp(`^\\s*${number}[\\t→]`).test(text)
  const next = output.slice(to + 1, to + 1 + 40)
  const previous = from === 0 ? '' : output.slice(output.lastIndexOf('\n', from - 2) + 1, from - 1).slice(0, 40)
  return isOf(next, Number(value) + 1) || isOf(previous, Number(value) - 1)
}

/** What of a line is shown. */
const cutOf = (line: string, { end, start }: Place): Place => {
  const [first, last] = [line.length - line.trimStart().length, line.trimEnd().length]
  if (last - first <= SHOWN) return { start: first, end: last }
  const from = Math.max(first, Math.min(last - SHOWN, Math.floor((start + end - SHOWN) / 2)))
  return { start: from, end: from + SHOWN }
}

/**
 * Where a number of an answer comes from: of the outputs from before anybody wrote it, the line that has most of the
 * `others` of its line, and of those the oldest. Null when in doubt.
 */
export const sourceOf = (
  items: ReadonlyArray<Item>,
  answer: ItemId,
  figure: Figure,
  others: ReadonlyArray<Figure>,
): Source | null => {
  const [whole = '', decimals] = figure.value.split('.')
  const groups = whole.replace(/\B(?=(\d{3})+$)/g, ',').split(',')
  const rest = decimals === undefined ? '' : `.${decimals}`
  const forms = [...new Set([`${whole}${rest}`, `${groups.join(',')}${rest}`])]
  const isIn = (text: string) => forms.some((form) => text.includes(form))
  // Also the start of a longer one with commas, as a row of values looks the same.
  const asWritten = new RegExp(
    `(?<![\\d.])${groups.join('[,_]?')}${decimals === undefined ? '(?:\\.0+)?' : `\\.${decimals}0*`}(?!\\.?\\d)`,
  )

  const answerAt = items.findIndex(({ id }) => id === answer)
  if (answerAt === -1) return null
  const wrote = items.slice(0, answerAt).findIndex((item) => {
    const { written } = sidesOf(item)
    return (isIn(written) || written.includes('_')) && asWritten.test(written)
  })
  const first = wrote === -1 ? answerAt : wrote
  /** Whether it printed something after that, or perhaps did. */
  const isLate = ({ until }: Item) => {
    if (until === undefined) return false
    const at = items.findIndex(({ id }) => id === until)
    return at === -1 || at >= first
  }
  let best: Source | null = null
  let most = isRare(figure) ? -1 : COMPANY - 1
  let left = MOST_LINES
  for (const item of items.slice(0, first)) {
    const { output, ran } = sidesOf(item)
    if (output === null || isLate(item)) continue
    let from = 0
    let [start, end] = [0, -1]
    let rewritten = output.indexOf('\r')
    // The next place of each form: looking for both from every line would go through all of the output each time.
    const next = forms.map((form) => output.indexOf(form))
    while (left-- > 0) {
      for (const [nth, form] of forms.entries())
        if (next[nth] !== -1 && (next[nth] ?? 0) < from) next[nth] = output.indexOf(form, from)
      const found = next.filter((at) => at >= 0)
      if (found.length === 0) break
      const at = Math.min(...found)
      // One line can be all of it.
      if (at > end) {
        start = output.lastIndexOf('\n', at) + 1
        end = output.indexOf('\n', at)
        if (end === -1) end = output.length
        if (rewritten !== -1 && rewritten < start) rewritten = output.indexOf('\r', start)
      }
      // Of one that was written anew only the last state counts, which no part of it tells.
      const isLong = end - start > LONG_LINE && (rewritten === -1 || rewritten >= end)
      const [near, far] = isLong
        ? [Math.max(start, at - LONG_LINE / 2), Math.min(end, at + LONG_LINE / 2)]
        : [start, end]
      from = isLong ? far : end + 1
      const line = printed(output.slice(near, far))
      if (line.length > LONG_LINE) continue
      // Where in a file a change is.
      if (line.startsWith('@@')) continue
      const numbers = figuresIn(line)
      for (const it of numbers) {
        // At either end, a number of a long line may be cut.
        if (!isSame(it, figure) || (isLong && (it.start === 0 || it.end === line.length))) continue
        if (isLineNumber(output, start, end, line, it)) continue
        const cut = cutOf(line, it)
        const there = numbers.filter(
          (other) => other !== it && counts(other) && other.start >= cut.start && other.end <= cut.end,
        )
        const shared = others.filter((other) => there.some((one) => isSame(one, other))).length
        if (shared <= most) continue
        most = shared
        best = {
          ...{ item, ran },
          shown: line.slice(cut.start, cut.end),
          number: { start: it.start - cut.start, end: it.end - cut.start },
          isCut: {
            before: near > start || line.slice(0, cut.start).trim() !== '',
            after: far < end || line.slice(cut.end).trim() !== '',
          },
          rest: line.slice(cut.start) + output.slice(far),
        }
        if (shared === others.length) return best
      }
    }
  }
  return best
}
