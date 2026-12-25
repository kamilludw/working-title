import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { forget, keep } from '../src/renderer/storage.ts'

const flushStorage = vi.fn()
const setItem = vi.fn()
const removeItem = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', { setItem, removeItem })
  vi.stubGlobal('window', { bridge: { flushStorage } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('goes to the disk once a second while something changes, and once more after the last change', () => {
  for (let i = 0; i < 25; i++) {
    keep('draft', `${i}`)
    vi.advanceTimersByTime(100)
  }
  expect(flushStorage).toHaveBeenCalledTimes(2)
  keep('draft', null)
  expect(removeItem).toHaveBeenCalledWith('draft')
  vi.advanceTimersByTime(60_000)
  expect(flushStorage).toHaveBeenCalledTimes(3)
})

it('has nothing to write when the storage is full', () => {
  setItem.mockImplementation(() => {
    throw new Error('QuotaExceededError')
  })
  keep('draft', 'long')
  vi.advanceTimersByTime(60_000)
  expect(flushStorage).not.toHaveBeenCalled()
})

it('forgets everything of a chat, and nothing of another one', () => {
  const kept = new Map(
    ['draft-a1', 'draft-images-a1', 'commit-p/a1', 'pr-p/a1/main', 'draft-b2', 'panel'].map((key) => [key, 'x']),
  )
  vi.stubGlobal('localStorage', {
    get length() {
      return kept.size
    },
    key: (index: number) => [...kept.keys()][index] ?? null,
    removeItem: (key: string) => kept.delete(key),
  })
  forget('a1')
  expect([...kept.keys()]).toEqual(['draft-b2', 'panel'])
})
