import { describe, expect, it } from 'vitest'
import { finishText, lengthOf } from '../src/renderer/finish.ts'
import { comesLate, endOfTurn, toRows } from '../src/renderer/rows.ts'
import { type Item, type ItemContent, ItemId } from '../src/shared/domain.ts'
import { momentOf } from '../src/shared/obstacleText.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe('when a chat finished', () => {
  it('counts whole minutes and hours', () => {
    expect([59_999, MINUTE, 59.9 * MINUTE, HOUR, 11 * HOUR + 25 * MINUTE, 50 * HOUR].map(lengthOf)).toEqual([
      '0 min',
      '1 min',
      '59 min',
      '1 h',
      '11 h 25 min',
      '50 h',
    ])
  })
  it('says how long it took once that was long, and only the time once that is an hour ago', () => {
    const to = Date.now()
    const took = (minutes: number, ago = 0) => finishText({ from: to - minutes * MINUTE, to }, to + ago * MINUTE)
    expect(took(685)).toBe(`${momentOf(to)}, after 11 h 25 min`)
    expect(took(10)).toBe(`${momentOf(to)}, after 10 min`)
    expect(took(10, 120)).toBe(`${momentOf(to)}, after 10 min`)
    expect(took(9)).toBeNull()
    expect(took(9, 59)).toBeNull()
    expect(took(9, 60)).toBe(momentOf(to))
  })
})

const item = (id: string, at: number | undefined, content: ItemContent): Item => ({
  id: ItemId.make(id),
  status: 'completed',
  content,
  ...(at !== undefined && { at }),
})
const said = item('said', 10, { _tag: 'AgentMessage', text: 'x' })

it('stands where the turn ended, below what its reply left out', () => {
  const asked = item('asked', undefined, { _tag: 'UserMessage', text: 'x' })
  const news = item('news', 30, { _tag: 'Notice', text: 'Done: x', news: true })
  const leftOut = item('leftOut', 25, { _tag: 'LeftOut', lines: ['x'] })
  const check = item('check', 21, { _tag: 'Check', command: 'x', output: '' })
  const after = (...items: ReadonlyArray<Item>) => {
    const rows = toRows(items)
    return rows[endOfTurn(rows, 20)]?.key
  }
  expect(after(asked, said, news)).toBe('said')
  expect(after(asked, said, leftOut, news)).toBe('leftOut')
  expect(after(asked, said, check, leftOut)).toBe('said')
  expect(after(asked)).toBe('asked')
  expect(after(news)).toBeUndefined()
})

it('knows a message that comes long after what is above it', () => {
  const message = (minutes: number | undefined) =>
    item('next', minutes === undefined ? undefined : 10 + minutes * MINUTE, { _tag: 'UserMessage', text: 'x' })
  const isLate = (...items: ReadonlyArray<Item>) => comesLate(toRows(items), items.length - 1)
  expect(isLate(said, message(61))).toBe(true)
  expect(isLate(said, message(59))).toBe(false)
  expect(isLate(said, message(undefined))).toBe(false)
  expect(isLate(message(61))).toBe(false)
})
