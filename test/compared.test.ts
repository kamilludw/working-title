import { Effect, Layer, Stream } from 'effect'
import { AsyncResult, AtomRegistry } from 'effect/reactivity'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Backend } from '../src/renderer/backend.ts'
import { otherOf } from '../src/renderer/files/Compared.tsx'
import type { Against } from '../src/renderer/files/state.ts'
import { ProjectId } from '../src/shared/domain.ts'

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each<Against>([
  { _tag: 'File', path: 'b.ts' },
  { _tag: 'Disk', path: 'a.ts' },
  { _tag: 'OnBase', path: 'a.ts' },
])('has what a file is compared with once the folder is there ($_tag)', async (against) => {
  let isThere = false
  const answers: Record<string, unknown> = {
    WatchFile: { content: { _tag: 'Text', text: 'one' } },
    ReadVersion: { name: 'origin/main', text: 'one' },
  }
  const client = (name: string) => {
    const answer = isThere ? Effect.succeed(answers[name]) : Effect.fail(new Error('The folder is gone.'))
    return name === 'WatchFile' ? Stream.concat(Stream.fromEffect(answer), Stream.never) : answer
  }
  const registry = AtomRegistry.make({
    initialValues: [[Backend.runtime.layer, Layer.succeed(Backend, client as never)]],
  })
  const atom = otherOf({ projectId: ProjectId.make('p'), threadId: null }, '/p', against)
  registry.mount(atom)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(AsyncResult.isFailure(registry.get(atom))).toBe(true)
  isThere = true
  await vi.advanceTimersByTimeAsync(10_000)
  expect(registry.get(atom)).toMatchObject({ _tag: 'Success', value: { text: 'one' } })
  registry.dispose()
})
