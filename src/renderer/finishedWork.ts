import type { Item, ItemId } from '../shared/domain.ts'
import { findingsIn } from '../shared/findings.ts'
import { beginsTurn } from '../shared/transcript.ts'
import { isReply, type Row } from './rows.ts'

/** Finished work, told in one line. Opened, its rows come after it in the same list: inside it, all would be drawn at once. */
export interface Work extends Row {
  readonly isOpen: boolean
  /** In milliseconds. Null for less than a minute, or when nobody knows. */
  readonly took: number | null
}
export const isWork = (row: Row): row is Work => 'isOpen' in row

/** Rounds of a run, and what goes on after a limit, are one piece of work for whoever reads it. */
const goesOn = ({ content }: Item) =>
  content._tag === 'UserMessage' && (content.by === 'keepGoing' || content.by === 'limit')

/** The rows of each piece of work, with what asked for it. The newest one may still go on. */
export const piecesOf = (rows: ReadonlyArray<Row>) => {
  const pieces: Array<[Row, ...Array<Row>]> = []
  for (const row of rows) {
    const [item] = row.items
    const last = pieces.at(-1)
    if (last && (!beginsTurn(item) || goesOn(item))) last.push(row)
    else pieces.push([row])
  }
  return pieces
}
export type Piece = ReturnType<typeof piecesOf>[number]
export const keyOf = ([first]: Piece) => first.key

const LONG_TEXT = 600
/** Only how the agent got there. A kind of step that isn't named here folds, as a tool does. */
const isStep = (item: Item) => {
  const { content, status } = item
  if (status === 'running') return false
  switch (content._tag) {
    case 'UserMessage':
      return goesOn(item) && status === 'completed'
    case 'AgentMessage':
      return content.text.length < LONG_TEXT && !content.asks && !content.replies && !findingsIn(content.text)
    // Between the rounds of a run it only says that they could go on.
    case 'Check':
      return status === 'completed'
    case 'Proposal':
    case 'Answers':
    case 'Notice':
    case 'Findings':
    case 'LeftOut':
    case 'Examples':
    case 'BugSearch':
    case 'Reviewed':
    case 'Slept':
    case 'Sent':
    case 'Did':
    case 'ThrownAway':
    case 'FilesRestored':
    case 'Merged':
      return false
    default:
      return true
  }
}

const RESTED = 120_000
/** The texts after which nothing came for a while: the agent had finished, and woke later. */
const beforeRest = (items: ReadonlyArray<Item>) =>
  new Set(
    items.flatMap(({ at, content, id }, index) => {
      const next = items[index + 1]?.at
      return content._tag === 'AgentMessage' && at !== undefined && next !== undefined && next - at >= RESTED
        ? [id]
        : []
    }),
  )

const MINUTE = 60_000
const tookOf = (from: number | undefined, to: number | undefined) =>
  from !== undefined && to !== undefined && to - from >= MINUTE ? to - from : null

/** Fewer rows are as short as their line. */
const FEWEST = 3
const foldPiece = (rows: Piece, stays: ReadonlySet<ItemId>, opened: ReadonlySet<string>) => {
  const reply = rows.findLastIndex(({ items: [item] }) => isReply(item))
  const end = reply < 0 ? rows.length : reply
  const shown: Array<Row | Work> = []
  let from = 0
  const foldUpTo = (to: number) => {
    const steps = rows.slice(from, to)
    const [first, ...others] = steps
    if (!first || steps.length < FEWEST) return shown.push(...steps)
    const items = [...first.items, ...others.flatMap(({ items }) => items)] as const
    const isOpen = items.some(({ id }) => opened.has(id))
    // Not to the next message, which can come days later.
    const below = rows[to]?.items[0] ?? items.at(-1)
    shown.push({ key: `work ${first.key}`, items, isOpen, took: tookOf(items[0].at, below?.at) })
    if (isOpen) shown.push(...steps)
  }
  for (const [at, row] of rows.slice(0, end).entries()) {
    const [item] = row.items
    if (isStep(item) && !stays.has(item.id)) continue
    foldUpTo(at)
    shown.push(row)
    from = at + 1
  }
  foldUpTo(end)
  return [...shown, ...rows.slice(end)]
}

/**
 * Folds the pieces whose key is in `finished`, but never the newest. `opened` has an item of each line that is open.
 * `items` are those that the pieces were made of, with what isn't shown.
 */
export const foldWork = (
  items: ReadonlyArray<Item>,
  pieces: ReadonlyArray<Piece>,
  finished: ReadonlySet<string>,
  opened: ReadonlySet<string>,
): ReadonlyArray<Row | Work> => {
  const stays = beforeRest(items)
  return pieces.flatMap(
    (piece, at): ReadonlyArray<Row | Work> =>
      at < pieces.length - 1 && finished.has(keyOf(piece)) ? foldPiece(piece, stays, opened) : piece,
  )
}
