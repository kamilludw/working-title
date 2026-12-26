import { Stream } from 'effect'
import { AsyncResult, Atom, AtomRegistry } from 'effect/reactivity'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { again } from '../src/renderer/again.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const started = (reads: ReadonlyArray<Stream.Stream<string, Error>>) => {
  let count = 0
  const atom = Atom.make(again(Stream.suspend(() => reads[count++] ?? Stream.never)))
  const registry = AtomRegistry.make()
  return { atom, registry, stop: registry.mount(atom), read: () => registry.get(atom), count: () => count }
}
const failing = Stream.fail(new Error('git took too long'))

test('what failed is asked for again after a rest, and what was known stays meanwhile', async () => {
  const { atom, count, read, registry } = started([
    Stream.concat(Stream.succeed('one'), failing),
    failing,
    Stream.concat(Stream.succeed('two'), Stream.never),
  ])
  const seen: Array<string> = []
  registry.subscribe(atom, ({ _tag }) => seen.push(_tag))
  await vi.advanceTimersByTimeAsync(9_000)
  expect(count()).toBe(1)
  expect(AsyncResult.isFailure(read())).toBe(true)
  expect(AsyncResult.value(read())).toMatchObject({
    value: 'one',
  })
  seen.length = 0
  await vi.advanceTimersByTimeAsync(10_000)
  expect(count()).toBe(2)
  // A lasting failure doesn't flicker.
  expect(new Set(seen)).toEqual(new Set(['Failure']))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(count()).toBe(3)
  expect(read()).toMatchObject({ _tag: 'Success', value: 'two' })
})

test('nothing is asked for once nobody shows it, nor twice after a refresh', async () => {
  const { atom, count, registry, stop } = started([failing, failing, failing])
  await vi.advanceTimersByTimeAsync(5_000)
  registry.refresh(atom)
  await vi.advanceTimersByTimeAsync(9_000)
  expect(count()).toBe(2)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(count()).toBe(3)
  stop()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(count()).toBe(3)
})
