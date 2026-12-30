import { legible } from '../shared/legible.ts'
import type { Lookout, Pace } from '../shared/lookout.ts'
import { nextRun } from '../shared/schedule.ts'

/** So many lines are a mistake rather than a list of what is left. */
export const MOST_LINES = 200
/** After so long with nothing left it no longer looks by itself, and what is gone is no longer shown. */
const WEEK = 7 * 24 * 60 * 60_000
/** Of those that are gone. Names that change with each look would pile up. */
const MOST_GONE = 20
const LONGEST = 300
const cut = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST)}…` : text)
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what colours are made of.
const plain = (text: string) => text.replace(/\u001B\[[\d;?]*[A-Za-z]/g, '')
const linesOf = (text: string) =>
  plain(text)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')

/** What a look came to. */
export type Seen =
  { readonly _tag: 'Rows'; readonly rows: Lookout['rows'] } | { readonly _tag: 'Trouble'; readonly why: string }

/** Reads what a script printed: for each thing its name, a tab, and details. */
export const readSeen = ({ code, stderr, stdout }: { code: number; stderr: string; stdout: string }): Seen => {
  const lines = linesOf(stdout)
  if (code !== 0)
    return {
      _tag: 'Trouble',
      why: cut(legible((linesOf(stderr).at(-1) ?? lines.at(-1) ?? '').trim())) || `it ended with code ${code}`,
    }
  if (lines.length > MOST_LINES) return { _tag: 'Trouble', why: `it printed more than ${MOST_LINES} lines` }
  const rows = new Map<string, string>()
  for (const line of lines) {
    const [name = '', ...details] = line.split('\t').map((part) => cut(legible(part.trim())))
    // Twice is still one thing.
    if (name !== '' && !rows.has(name)) rows.set(name, details.filter(Boolean).join(' '))
  }
  return { _tag: 'Rows', rows: [...rows].map(([name, details]) => ({ name, details })) }
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6] as const
/** The first moment after `since`. Those that were missed are gone. */
export const nextLook = (pace: Pace, since: number): number | null => {
  if (pace._tag === 'Once') return null
  if (pace._tag === 'Daily') return nextRun({ _tag: 'Weekly', days: EVERY_DAY, time: pace.time }, since)
  const step = pace.minutes * 60_000
  return since < pace.from ? pace.from : pace.from + (Math.floor((since - pace.from) / step) + 1) * step
}

const MOST_NAMED = 5
const areOrIs = (names: ReadonlyArray<string>, how: string) => {
  if (names.length === 0) return []
  const more = names.length - MOST_NAMED
  const named = [...names.slice(0, MOST_NAMED), ...(more > 0 ? [`${more} more`] : [])]
  return [`${new Intl.ListFormat('en-GB').format(named)} ${names.length === 1 ? 'is' : 'are'} ${how}`]
}
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`)

/**
 * What a lookout is after a look, and what the user hears of it, which is mostly nothing. `asked`: the user wanted this
 * look, so that its failure is news each time.
 */
export const afterLook = (
  before: Lookout,
  seen: Seen,
  now: number,
  asked: boolean,
): { readonly lookout: Lookout; readonly news: string | null } => {
  const { pace } = before
  const isDue = before.next !== null && before.next <= now
  const isLast = pace._tag === 'Once' && isDue
  const next = pace._tag === 'Once' && !isDue ? before.next : nextLook(pace, now)
  if (seen._tag === 'Trouble')
    return {
      lookout: { ...before, next: before.next === null ? null : next, trouble: seen.why },
      news: before.trouble === null || asked || isLast ? sentence(`Couldn’t look: ${seen.why}`) : null,
    }
  const { rows } = seen
  const has = (all: ReadonlyArray<{ readonly name: string }>, name: string) => all.some((one) => one.name === name)
  const come = rows.filter(({ name }) => !has(before.rows, name)).map(({ name }) => name)
  const went = before.rows.filter(({ name }) => !has(rows, name)).map(({ name }) => name)
  const gone = [...went.map((name) => ({ name, seenAt: before.seenAt })), ...before.gone]
    .filter(({ name, seenAt }) => !has(rows, name) && now - seenAt < WEEK)
    .slice(0, MOST_GONE)
  const emptySince = rows.length > 0 ? null : (before.emptySince ?? now)
  const isOver = emptySince !== null && now - emptySince >= WEEK
  const changes = [
    ...areOrIs(
      come.filter((name) => !has(before.gone, name)),
      'new',
    ),
    ...areOrIs(
      come.filter((name) => has(before.gone, name)),
      'back',
    ),
    ...areOrIs(went, 'gone'),
  ]
  const left = rows.length === 0 ? 'Nothing left.' : `${rows.length} left.`
  return {
    lookout: { ...before, rows, gone, emptySince, seenAt: now, trouble: null, next: isOver ? null : next },
    news:
      changes.length === 0 && !isLast
        ? null
        : rows.length === 0 || changes.length === 0
          ? left
          : `${changes.join(', ')}. ${left}`,
  }
}
