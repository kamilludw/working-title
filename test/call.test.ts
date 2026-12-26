import { Cause, Deferred, Effect, Exit, Layer } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { describe, expect, it } from 'vitest'
import { Backend, send } from '../src/renderer/backend.ts'
import { errorAtom, messageOf, reporting } from '../src/renderer/call.ts'

const no = (message: string) => Exit.failCause(Cause.fail(new Error(message)))
const make = () => {
  const registry = AtomRegistry.make()
  return {
    registry,
    after: (actions: ReadonlyArray<string>, exit: Exit.Exit<unknown, unknown>) => {
      reporting(registry)(new Set(actions), exit)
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
  it('stays when the same action, under way at the same time, works for something else', () => {
    const { after, registry } = make()
    const other = reporting(registry)
    after(['SaveFile'], no('Not saved.'))
    other(new Set(['SaveFile']), Exit.void)
    expect(registry.get(errorAtom)).toBe('Not saved.')
    expect(after(['SaveFile'], Exit.void)).toBeNull()
  })
})

describe('a request', () => {
  /** The app before its backend is there. `connect` has it answer. */
  const start = () => {
    const client = Deferred.makeUnsafe<Backend['Service']>()
    const registry = AtomRegistry.make({
      initialValues: [[Backend.runtime.layer, Layer.effect(Backend, Deferred.await(client))]],
    })
    // As the page does, for as long as it is there.
    registry.mount(Backend.runtime)
    const connect = () => Effect.runSync(Deferred.succeed(client, (() => Effect.void) as never))
    return { connect, registry }
  }

  it('has its own outcome, however others that are under way end', async () => {
    const { connect, registry } = start()
    connect()
    const slow = Deferred.makeUnsafe<void>()
    const isSlow = send(registry, () => Deferred.await(slow))
    void send(registry, () => Effect.never)
    expect(await send(registry, () => Effect.succeed(1))).toEqual(Exit.succeed(1))
    expect(await send(registry, () => Effect.fail(new Error('No.')))).toEqual(no('No.'))
    Effect.runSync(Deferred.succeed(slow, undefined))
    expect(await isSlow).toEqual(Exit.void)
  })
  it('ends when it could not even be made', async () => {
    const { connect, registry } = start()
    connect()
    const exit = await send(registry, () => {
      throw new Error('Not made.')
    })
    expect(Exit.isFailure(exit) && messageOf(exit.cause)).toBe('Not made.')
  })
  it('waits for the backend, and none is lost', async () => {
    const { connect, registry } = start()
    const both = Promise.all([1, 2].map((n) => send(registry, () => Effect.succeed(n))))
    connect()
    expect(await both).toEqual([Exit.succeed(1), Exit.succeed(2)])
  })
})
