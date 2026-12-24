import { Cause, Exit } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { describe, expect, it } from 'vitest'
import { errorAtom, report } from '../src/renderer/call.ts'

const no = (message: string) => Exit.failCause(Cause.fail(new Error(message)))
const make = () => {
  const registry = AtomRegistry.make()
  return {
    registry,
    after: (actions: ReadonlyArray<string>, exit: Exit.Exit<unknown, unknown>) => {
      report(registry, new Set(actions), exit)
      return registry.get(errorAtom)
    },
  }
}

describe('the error above everything', () => {
  it('stays until what failed works, whatever else does meanwhile', () => {
    const { after } = make()
    expect(after(['SendTurn'], no('Not sent.'))).toBe('Not sent.')
    expect(after(['PinThread'], Exit.void)).toBe('Not sent.')
    expect(after(['SendTurn'], Exit.void)).toBeNull()
  })
  it('goes when a part of what failed works in another way', () => {
    const { after } = make()
    after(['CreateThread', 'SendTurn'], no('Not sent.'))
    expect(after(['CreateScratchChat', 'SendTurn'], Exit.void)).toBeNull()
  })
  it('is the newest one, and only what set it takes it away', () => {
    const { after, registry } = make()
    after(['SendTurn'], no('Not sent.'))
    registry.set(errorAtom, 'This image could not be read.')
    expect(after(['SendTurn'], Exit.void)).toBe('This image could not be read.')
    after(['PinThread'], no('Not pinned.'))
    expect(after(['SendTurn'], Exit.void)).toBe('Not pinned.')
  })
})
