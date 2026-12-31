import { Effect, Stream } from 'effect'
import { AsyncResult, AtomRegistry } from 'effect/reactivity'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type Backend, workspaceAtom } from '../src/renderer/backend.ts'
import { clearIfDue, clearingAtom, startClearing } from '../src/renderer/clearAway.ts'
import { OFF } from '../src/renderer/clearing.ts'
import { replyAtom, reviewAtom } from '../src/renderer/pullRequestAtoms.ts'
import { openedAtom } from '../src/renderer/ui.ts'
import { makingsAtom } from '../src/renderer/worktrees.ts'
import { ProjectId, type Thread, ThreadId } from '../src/shared/domain.ts'
import { Rejected } from '../src/shared/rejected.ts'

const DAY = 24 * 60 * 60_000
const SHOP = ProjectId.make('shop')
const LOSS = { files: 0, commits: 0, repositories: 0 }
const chat = (id: string, path: string) =>
  ({
    ...{ id, projectId: SHOP, worktree: { path, base: null }, archived: false, pinned: false, unread: null },
    ...{ background: [], timer: null, queue: [], state: { _tag: 'Idle' }, moveLine: null },
  }) as unknown as Thread

/** The window of someone with two merged worktrees, `/one` and `/two`, and a chat in each. */
const setup = () => {
  const asked: Array<string> = []
  const stays = new Map<string, string>()
  const removing = { before: (_path: string | undefined): void => {} }
  const listed = ['/one', '/two', '/open']
  const streams: Record<string, ReadonlyArray<unknown>> = {
    InspectWorktrees: ['/one', '/two', '/open'].map((path) => ({
      path,
      state: { loss: LOSS, merged: path !== '/open', ignored: [] },
    })),
  }
  const client = ((name: string, payload?: { path?: string; threadId?: string }) => {
    if (name in streams) return Stream.fromIterable(streams[name] ?? [])
    if (name.startsWith('Watch')) return Stream.make([])
    if (name === 'ListWorktrees') return Effect.succeed(listed.map((path) => ({ path, gone: false, fixed: null })))
    const why = stays.get(payload?.path ?? '')
    if (name === 'WhyStays') return Effect.succeed(why ?? null)
    return Effect.suspend(() => {
      if (name === 'RemoveWorktree') {
        removing.before(payload?.path)
        if (why) return Effect.fail(new Rejected({ message: why }))
      }
      asked.push(`${name} ${payload?.path ?? payload?.threadId}`)
      return Effect.void
    })
  }) as unknown as Backend['Service']
  const registry = AtomRegistry.make({
    initialValues: [
      [
        workspaceAtom,
        AsyncResult.success({
          ...{ accounts: [], grants: [], projects: [{ id: SHOP, name: 'shop', path: '/shop', allowed: [] }] },
          threads: [chat('chat-1', '/one'), chat('chat-2', '/two')],
        }),
      ],
      [makingsAtom, []],
    ],
  })
  const set = (last: number, on = true) => registry.set(clearingAtom(SHOP), { ...OFF, on, last })
  const now = () => registry.get(clearingAtom(SHOP))
  const day = () => Effect.runPromise(clearIfDue(client, registry, SHOP))
  const start = () => Effect.runPromise(startClearing(client, registry, SHOP))
  return { asked, day, listed, now, registry, removing, set, start, stays, streams }
}
const ALL = ['RemoveWorktree /one', 'ArchiveThread chat-1', 'RemoveWorktree /two', 'ArchiveThread chat-2']

const confirm = vi.fn()
beforeEach(() => {
  confirm.mockReset()
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, text: string) => kept.set(key, text),
    removeItem: (key: string) => kept.delete(key),
    key: (at: number) => [...kept.keys()][at] ?? null,
    get length() {
      return kept.size
    },
  })
  vi.stubGlobal('window', { bridge: { confirmRemoveWorktrees: confirm, flushStorage: () => {} } })
})
afterEach(() => vi.unstubAllGlobals())

it('clears them away once a day, archives their chats last, and says which went', async () => {
  const { asked, day, now, set } = setup()
  set(Date.now() - DAY + 60_000)
  await day()
  expect(asked).toEqual([])
  set(Date.now() - DAY)
  await day()
  expect(asked).toEqual(ALL)
  expect(now().cleared.map(({ name }) => name)).toEqual(['two', 'one'])
  await day()
  expect(asked).toEqual(ALL)
  expect(confirm).not.toHaveBeenCalled()
})

it('touches nothing while it is off, or when the clock may have been set', async () => {
  const { asked, day, now, set } = setup()
  set(0, false)
  await day()
  expect(now().last).toBe(0)
  for (const last of [Date.now() + DAY, Date.now() - 30 * DAY]) {
    set(last)
    await day()
    expect(Date.now() - now().last).toBeLessThan(60_000)
  }
  expect(asked).toEqual([])
})

it('leaves one that the backend keeps, with its chat, and goes on with the next', async () => {
  const { asked, day, now, set, stays } = setup()
  stays.set('/one', 'A program works there.')
  set(Date.now() - DAY)
  await day()
  expect(asked).toEqual(['RemoveWorktree /two', 'ArchiveThread chat-2'])
  expect(now().cleared.map(({ name }) => name)).toEqual(['two'])
})

it('looks again before each one: at what was typed, opened, deleted or switched off meanwhile', async () => {
  for (const change of [
    () => localStorage.setItem('draft-chat-2', '"And round the total"'),
    ({ registry }: ReturnType<typeof setup>) =>
      registry.set(clearingAtom(SHOP), { ...registry.get(clearingAtom(SHOP)), on: false }),
    ({ streams }: ReturnType<typeof setup>) =>
      Object.assign(streams, { WatchFollowUps: [[{ threadId: 'chat-2', text: '', at: 1 }]] }),
  ]) {
    localStorage.removeItem('draft-chat-2')
    const app = setup()
    app.set(Date.now() - DAY)
    app.removing.before = () => void change(app)
    await app.day()
    expect(app.asked, String(change)).toEqual(ALL.slice(0, 2))
  }
})

it('keeps one while a chat there has a reply or a review that isn’t sent', async () => {
  const draft = (text: string) => ({ body: text, headSha: 'a' })
  const [chat1, chat2] = ['chat-1', 'chat-2'].map((id) => ThreadId.make(id))
  if (!chat1 || !chat2) return expect.unreachable()
  const cases: ReadonlyArray<(app: ReturnType<typeof setup>['registry'], text: string | null) => void> = [
    (registry, text) => registry.set(replyAtom('discussion'), text),
    (registry, text) => registry.set(reviewAtom('https://github.com/a/b/pull/1'), text === null ? null : draft(text)),
  ]
  for (const write of cases) {
    const { asked, day, registry, set } = setup()
    const round = async () => {
      registry.set(openedAtom, null)
      asked.length = 0
      set(Date.now() - DAY)
      await day()
      return asked.filter((it) => it.startsWith('Remove'))
    }
    registry.set(openedAtom, chat2)
    write(registry, 'Because of the total')
    expect(await round()).toEqual(['RemoveWorktree /one'])
    // Going on with it in another chat, or an empty box.
    registry.set(openedAtom, chat1)
    write(registry, 'Because of the sum')
    expect(await round()).toEqual(['RemoveWorktree /two'])
    write(registry, ' ')
    expect(await round()).toEqual(ALL.filter((it) => it.startsWith('Remove')))
    registry.set(openedAtom, chat2)
    write(registry, 'Once more')
    registry.set(openedAtom, chat1)
    write(registry, null)
    expect(await round()).toEqual(ALL.filter((it) => it.startsWith('Remove')))
  }
})

it('asks before the first time, about those that would go now', async () => {
  const app = setup()
  app.stays.set('/two', 'It was used in the last week.')
  confirm.mockResolvedValue(null)
  await app.start()
  expect(confirm.mock.calls[0]?.[0]).toMatchObject([{ name: 'one', chats: 1, mergedBranch: null }])
  expect(confirm.mock.calls[0]?.[1]).toEqual({ _tag: 'ClearAway' })
  expect([app.asked, app.now()]).toEqual([[], OFF])
  confirm.mockResolvedValue({ deleteBranches: false })
  await app.start()
  expect(app.asked).toEqual(ALL.slice(0, 2))
  expect(app.now().on).toBe(true)
})

it('asks nothing when there is none to go', async () => {
  const app = setup()
  for (const path of ['/one', '/two']) app.stays.set(path, 'It was used in the last week.')
  await app.start()
  expect(confirm).not.toHaveBeenCalled()
  expect([app.asked, app.now().on]).toEqual([[], true])
})

it('takes no answer for no yes', async () => {
  const { asked, day, removing, set, streams } = setup()
  set(Date.now() - DAY)
  removing.before = () => void Object.assign(streams, { WatchTerminals: [] })
  await day()
  expect(asked).toEqual(['RemoveWorktree /one'])
})

it('keeps the chat and the files of one that the user came back to while it went', async () => {
  for (const [key, text] of [
    ['draft-chat-1', '"And round the total"'],
    ['unsaved-/one/a.ts', JSON.stringify({ text: 'const a = 1', version: null })],
  ] as const) {
    const app = setup()
    app.set(Date.now() - DAY)
    app.removing.before = () => localStorage.setItem(key, text)
    await app.day()
    expect(app.asked, key).toEqual(['RemoveWorktree /one', ...ALL.slice(2)])
    expect(app.now().cleared.map(({ name }) => name)).toEqual(['two', 'one'])
    expect(localStorage.getItem(key)).toBe(text)
    localStorage.removeItem(key)
  }
})

it('tells of one that went while the window closed, and archives its chat then', async () => {
  const app = setup()
  app.stays.set('/two', 'A program works there.')
  app.set(Date.now() - DAY)
  let kept: string | null = null
  app.removing.before = (path) => {
    if (path === '/one') kept = localStorage.getItem('clearing-shop')
  }
  await app.day()

  // The backend is still at it when the window is back.
  const later = setup()
  later.registry.set(clearingAtom(SHOP), JSON.parse(kept ?? ''))
  await later.day()
  expect([later.asked, later.now().cleared]).toEqual([[], []])
  later.listed.shift()
  await later.day()
  expect(later.asked).toEqual(['ArchiveThread chat-1'])
  expect(later.now().cleared.map(({ name }) => name)).toEqual(['one'])
  await later.day()
  expect(later.asked).toHaveLength(1)
})

it('does not claim one that stayed and that somebody else removes later', async () => {
  const app = setup()
  app.stays.set('/one', 'A program works there.').set('/two', 'A program works there.')
  app.set(Date.now() - DAY)
  let kept = ''
  app.removing.before = () => {
    kept ||= localStorage.getItem('clearing-shop') ?? ''
  }
  await app.day()
  app.listed.length = 0
  await app.day()

  const later = setup()
  later.registry.set(clearingAtom(SHOP), JSON.parse(kept))
  vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60_000, toFake: ['Date'] })
  await later.day()
  later.listed.length = 0
  await later.day()
  vi.useRealTimers()
  for (const { asked, now } of [app, later]) expect([asked, now().cleared]).toEqual([[], []])
})
