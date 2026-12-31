import { Schema } from 'effect'
import type { Item } from './domain.ts'
import { legible } from './legible.ts'

/** What a reviewer found wrong. All of it is from an agent: `file` can be any text. */
export const Finding = Schema.Struct({
  file: Schema.String,
  /** Counted from 1, and sometimes a few lines off. */
  line: Schema.NullOr(Schema.Number),
  /** What is on that line, often without its indentation. Empty when nobody knows. */
  code: Schema.String,
  summary: Schema.String,
  /** What goes wrong, and when. Can be empty. */
  failure: Schema.String,
  /** Set when it is about something that the user asked for, in their words, as far as the reviewer tells the truth. */
  asked: Schema.optionalKey(Schema.Struct({ words: Schema.String, done: Schema.Literals(['no', 'partly']) })),
  /** What Claude says became of it, and how many times it has said so. */
  outcome: Schema.optionalKey(
    Schema.Struct({ is: Schema.Literals(['fixed', 'skipped', 'no_change_needed']), times: Schema.Number }),
  ),
})
export type Finding = typeof Finding.Type
type Asked = NonNullable<Finding['asked']>
const isDone = Schema.is(Finding.fields.asked.schema.fields.done)
const isOutcome = Schema.is(Finding.fields.outcome.schema.fields.is)

/** How an agent is to end a review, so that the app can show each finding at its line. */
export const ASK_FOR_FINDINGS = `Say in a sentence or two what you think of it. Then end with your findings in a block like this, the worst first, or \`[]\` in it if there is nothing:
\`\`\`findings
[{"file": "src/a.ts", "line": 12, "code": "that line, exactly", "summary": "what is wrong", "failure_scenario": "what goes wrong, and when"}]
\`\`\``

const LONGEST = 2_000
/** More than that is no review. */
const MOST = 200
const cleaned = (value: unknown) =>
  typeof value === 'string' ? legible(value.slice(0, LONGEST).toWellFormed().replace(/\s+/g, ' ').trim()) : ''

const toAsked = (asked: unknown, done: unknown): Asked | null => {
  const words = cleaned(asked)
  return words !== '' && isDone(done) ? { words, done } : null
}

const toFinding = (value: unknown): Finding | null => {
  if (typeof value !== 'object' || value === null) return null
  const { asked, code, done, failure_scenario, file, line, outcome, summary } = value as Record<string, unknown>
  const missing = toAsked(asked, done)
  const finding = {
    file: cleaned(file),
    line: Number.isSafeInteger(line) && Number(line) > 0 ? Number(line) : null,
    code: typeof code === 'string' && code.length <= LONGEST ? code.replace(/\r\n?/g, '\n') : '',
    summary: cleaned(summary),
    failure: cleaned(failure_scenario),
    ...(missing && { asked: missing }),
    ...(isOutcome(outcome) && { outcome: { is: outcome, times: 1 } }),
  }
  if (finding.summary === '') return null
  // What isn't there is in no file.
  if (finding.file === '') return missing && { ...finding, line: null, code: '' }
  return finding
}
/** Null when one of them can't be read, or there are too many: whoever shows them then shows the text itself. */
export const toFindings = (values: unknown): ReadonlyArray<Finding> | null => {
  if (!Array.isArray(values) || values.length > MOST) return null
  const findings = values.flatMap((value) => toFinding(value) ?? [])
  return findings.length === values.length ? findings : null
}
const parsed = (json: string) => {
  try {
    return toFindings(JSON.parse(json))
  } catch {
    return null
  }
}

/** The last block of findings in a text, and what is around it. Not one inside another block of code. */
const cutOut = (text: string) => {
  if (!/^ {0,3}`{3,}findings\s*$/m.test(text)) return null
  let open: { readonly marks: string; readonly start: number; readonly from: number | null } | null = null
  let found: { readonly start: number; readonly from: number; readonly to: number; readonly end: number } | null = null
  let at = 0
  for (const line of text.split('\n')) {
    const next = at + line.length + 1
    const [, marks = '', info = ''] = /^ {0,3}(`{3,}|~{3,})\s*(.*?)\s*$/.exec(line) ?? []
    if (open === null) {
      if (marks !== '' && !(marks.startsWith('`') && info.includes('`')))
        open = { marks, start: at, from: marks.startsWith('`') && info === 'findings' ? next : null }
    } else if (marks.startsWith(open.marks) && info === '') {
      if (open.from !== null) found = { start: open.start, from: open.from, to: at, end: next }
      open = null
    }
    at = next
  }
  const isClosed = open === null || open.from === null
  const block =
    open !== null && open.from !== null ? { ...open, from: open.from, to: text.length, end: text.length } : found
  if (block === null) return null
  return {
    before: text.slice(0, block.start).trimEnd(),
    json: text.slice(block.from, block.to),
    after: text.slice(block.end).trim(),
    isClosed,
  }
}

export interface Told {
  readonly before: string
  readonly after: string
  /** Null while they are being written. */
  readonly findings: ReadonlyArray<Finding> | null
}
/** The findings that an agent's text ends with. Null when it has none, or none that can be read. */
export const findingsIn = (text: string, isRunning = false): Told | null => {
  const cut = cutOut(text)
  if (cut === null) return null
  const { after, before, isClosed, json } = cut
  if (!isClosed) return isRunning ? { before, after, findings: null } : null
  const findings = parsed(json)
  return findings && { before, after, findings }
}

/** How many there are, for a title. */
export const countOf = ({ length }: ReadonlyArray<Finding>) =>
  length === 0 ? 'No findings' : `${length} ${length === 1 ? 'finding' : 'findings'}`
export const placeOf = ({ file, line }: Pick<Finding, 'file' | 'line'>) => (line === null ? file : `${file}:${line}`)

export const DONE: Record<Asked['done'], string> = { no: 'not done', partly: 'partly' }
export const askedText = ({ done, words }: Asked) => `${DONE[done]}: “${words}”`
/** Leaves out the quotes that aren't in what the user `said`. */
export const withoutInvented = (findings: ReadonlyArray<Finding>, said: string) => {
  const text = legible(said.replace(/\s+/g, ' '))
  return findings.map((finding): Finding => {
    const { asked, ...others } = finding
    return !asked || text.includes(asked.words) ? finding : others
  })
}

/** What Claude says became of one. */
export const OUTCOMES = { fixed: 'fixed', no_change_needed: 'needs no change', skipped: 'left open' } as const

/** The findings as a list, for whoever doesn't get the card. */
export const listOf = (findings: ReadonlyArray<Finding>) =>
  findings.length === 0
    ? 'No findings.'
    : findings
        .map((finding) => {
          const { asked, failure, outcome, summary } = finding
          const about = [
            ...(finding.file === '' ? [] : [`\`${placeOf(finding).replaceAll('`', '')}\``]),
            ...(asked ? [`(${askedText(asked)})`] : []),
            ...(outcome ? [`(${OUTCOMES[outcome.is]})`] : []),
          ].join(' ')
          const first = `- ${about === '' ? '' : `${about}: `}${summary}`
          return failure === '' ? first : `${first}\n  ${failure}`
        })
        .join('\n')
/** An agent's text with a list instead of the block. `said` is what the user said, where that is known. */
export const readable = (text: string, said?: string) => {
  const told = findingsIn(text)
  if (!told?.findings) return text
  const findings = said === undefined ? told.findings : withoutInvented(told.findings, said)
  return [told.before, listOf(findings), told.after].filter((part) => part !== '').join('\n\n')
}

/** An agent's text without the block, also one that can't be read, and what to say instead. */
export const withoutBlock = (text: string) => {
  const cut = cutOut(text)
  if (cut === null) return { text, instead: '' }
  const findings = cut.isClosed ? parsed(cut.json) : null
  return {
    text: [cut.before, cut.after].filter((part) => part !== '').join('\n\n'),
    instead: findings ? `${countOf(findings)}.` : '',
  }
}

/** The surest first. Two without a line are not on the same one. */
const isSame: ReadonlyArray<(a: Finding, b: Finding) => boolean> = [
  (a, b) => a.line === b.line && a.summary === b.summary,
  (a, b) => a.summary === b.summary,
  (a, b) => a.line !== null && a.line === b.line,
]
/** The findings of a card after some were reported again. Null when it has none of those. */
const withOutcomes = (card: ReadonlyArray<Finding>, again: ReadonlyArray<Finding>) => {
  const told = new Map<number, Finding>()
  let others = again
  // All of them each time, or one could take the place of another that fits better.
  for (const isIt of isSame)
    others = others.filter((it) => {
      const at = card.findIndex((one, at) => !told.has(at) && one.file === it.file && isIt(one, it))
      if (at >= 0) told.set(at, it)
      return at < 0
    })
  if (told.size === 0) return null
  const after = card.map((one, at): Finding => {
    const outcome = told.get(at)?.outcome
    return outcome ? { ...one, outcome: { ...outcome, times: (one.outcome?.times ?? 0) + 1 } } : one
  })
  return [...after, ...others]
}
/**
 * What an item changes in a chat. Claude reports findings again to say what became of them: that changes the newest card
 * that has them, and stays the step that it was.
 */
export const reported = (items: ReadonlyArray<Item>, item: Item): ReadonlyArray<Item> => {
  const { content } = item
  if (content._tag !== 'Findings' || !content.findings.some(({ outcome }) => outcome)) return [item]
  for (const card of items.toReversed()) {
    const findings = card.content._tag === 'Findings' && withOutcomes(card.content.findings, content.findings)
    if (!findings) continue
    const step = items.find(({ id }) => id === item.id)
    return [{ ...card, content: { _tag: 'Findings', findings } }, ...(step ? [{ ...step, status: item.status }] : [])]
  }
  return [item]
}
