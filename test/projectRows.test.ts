import { assert, describe, it } from '@effect/vitest'
import { AsyncResult } from 'effect/reactivity'
import { type Holds, holds, nothingYet, withFilled } from '../src/renderer/projectRows.ts'

type Name = 'Setup' | 'Ports' | 'Skills'
const rows = (setup: Holds, ports: Holds, skills: Holds) =>
  new Map<Name, Holds>([
    ['Setup', setup],
    ['Ports', ports],
    ['Skills', skills],
  ])
const NONE: ReadonlySet<Name> = new Set()

describe('rows of the project page', () => {
  it('are in neither place until it is known what they hold', () => {
    const known = rows(null, false, true)
    assert.deepStrictEqual([...withFilled(NONE, known)], ['Skills'])
    assert.deepStrictEqual(nothingYet(withFilled(NONE, known), known), ['Ports'])
  })
  it('stay once they were shown, also when they are emptied', () => {
    const shown = withFilled(NONE, rows(true, false, false))
    const emptied = rows(false, false, false)
    assert.strictEqual(withFilled(shown, emptied), shown)
    assert.deepStrictEqual(nothingYet(shown, emptied), ['Ports', 'Skills'])
  })
  it('hold something when they could not be read, so that this shows', () => {
    const isLong = (text: string) => text.length > 3
    assert.isNull(holds(AsyncResult.initial(), isLong))
    assert.isTrue(holds(AsyncResult.fail('no'), isLong))
    assert.isTrue(holds(AsyncResult.success('long'), isLong))
    assert.isFalse(holds(AsyncResult.success('no'), isLong))
  })
})
