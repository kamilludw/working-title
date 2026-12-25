import type { KeyboardEvent } from 'react'
import { expect, it } from 'vitest'
import { isFinishKey } from '../src/renderer/finishKey.ts'

it('⌘⏎ and ⌃⏎ finish a text, but not while a word is being composed', () => {
  const press = (over: object, isComposing = false) =>
    isFinishKey({
      key: 'Enter',
      metaKey: false,
      ctrlKey: false,
      nativeEvent: { isComposing },
      ...over,
    } as KeyboardEvent)
  expect(press({ metaKey: true })).toBe(true)
  expect(press({ ctrlKey: true })).toBe(true)
  expect(press({})).toBe(false)
  expect(press({ key: 'a', metaKey: true })).toBe(false)
  expect(press({ metaKey: true }, true)).toBe(false)
})
