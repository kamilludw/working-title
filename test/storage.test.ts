import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { keep } from '../src/renderer/storage.ts'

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
