import { Effect, Stream } from 'effect'
import { AsyncResult, AtomRegistry } from 'effect/reactivity'
import { expect, it } from 'vitest'
import { type Backend, workspaceAtom } from '../src/renderer/backend.ts'
import { offerRemoval } from '../src/renderer/removeWorktrees.ts'
import type { Thread } from '../src/shared/domain.ts'

it('offers no worktree in which a chat that stays works', async () => {
  const chat = (id: string, path: string, archived: boolean) =>
    ({ id, projectId: 'shop', archived, worktree: { path } }) as unknown as Thread
  const main = chat('main', '/shared', false)
  const old = chat('old', '/own', true)
  const [beside, apart] = [chat('beside', '/shared', false), chat('apart', '/own', false)]
  const threads = [main, old, beside, apart]
  const registry = AtomRegistry.make({
    initialValues: [[workspaceAtom, AsyncResult.success({ accounts: [], grants: [], projects: [], threads })]],
  })
  const looked: Array<string> = []
  const client = ((name: string, { path }: { path: string }) => {
    if (name === 'ListWorktrees')
      return Effect.succeed(['/shared', '/own'].map((path) => ({ path, gone: false, fixed: null })))
    looked.push(path)
    return Stream.empty
  }) as unknown as Backend['Service']
  // Not even looked at, which is what comes before the question.
  await Effect.runPromise(Effect.ignore(offerRemoval(client, registry, [beside])))
  expect(looked).toEqual([])
  // One that is archived, or put away with it, needs none.
  await Effect.runPromise(Effect.ignore(offerRemoval(client, registry, [apart])))
  expect(looked).toEqual(['/own'])
})
