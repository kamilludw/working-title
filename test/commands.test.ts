import { globSync, readFileSync } from 'node:fs'
import { assert, describe, it } from '@effect/vitest'
import { arrange, inOrder, neighbour, nextNeeding, shownProjects } from '../src/renderer/chats.ts'
import { isPressed } from '../src/renderer/commands.ts'
import { best, score } from '../src/renderer/fuzzy.ts'
import { ApprovalId, ProjectId, SCRATCH, type Thread, ThreadId } from '../src/shared/domain.ts'

describe('fuzzy', () => {
  it('wants the letters in order, and prefers runs and beginnings of words', () => {
    assert.isNull(score('xyz', 'src/App.tsx'))
    assert.isNull(score('ppa', 'app'))
    const files = ['src/happy/index.ts', 'src/App.tsx', 'docs/a-long-plan.md', 'src/a/p/p.ts']
    assert.strictEqual(best(files, 'app', (file) => file, 10)[0], 'src/App.tsx')
    assert.deepStrictEqual(
      best(files, 'alp', (file) => file, 1),
      ['docs/a-long-plan.md'],
    )
    assert.deepStrictEqual(
      best(files, ' ', (file) => file, 2),
      files.slice(0, 2),
    )
  })
})

describe('chats', () => {
  const [home, work] = ['home', 'work'].map((id) => ({ id: ProjectId.make(id), name: id, path: `/${id}`, allowed: [] }))
  const chat = (id: string, over: Partial<Thread> = {}) =>
    ({
      id: ThreadId.make(id),
      projectId: home?.id,
      title: `Chat ${id}`,
      pinned: false,
      archived: false,
      unread: null,
      state: { _tag: 'Idle' },
      background: [],
      ...over,
    }) as Thread
  const waiting = (since: number): Partial<Thread> => ({
    state: { _tag: 'AwaitingApproval', since, approvalId: ApprovalId.make('a') },
  })
  const projects = home && work ? [home, work] : []
  const all = { closed: [], openArchives: [], filter: '' }
  const ids = (threads: ReadonlyArray<Thread>) => threads.map(({ id }) => id as string)

  it('puts pinned ones first and archived ones last, and keeps the order otherwise', () => {
    const threads = [chat('d'), chat('c', { archived: true }), chat('b', { pinned: true }), chat('a')]
    assert.deepStrictEqual(ids(inOrder(arrange({ projects, threads }, all))), ['b', 'd', 'a'])
    const open = { ...all, openArchives: projects.map(({ id }) => id) }
    assert.deepStrictEqual(ids(inOrder(arrange({ projects, threads }, open))), ['b', 'd', 'a', 'c'])
    const closed = { ...open, closed: projects.map(({ id }) => id) }
    assert.deepStrictEqual(inOrder(arrange({ projects, threads }, closed)), [])
  })

  it('filters by title across projects, only when there are many', () => {
    const many = Array.from({ length: 15 }, (_, n) => chat(`${n}`, n === 3 && work ? { projectId: work.id } : {}))
    const view = { ...all, closed: projects.map(({ id }) => id), filter: ' CHAT 3' }
    assert.lengthOf(arrange({ projects, threads: many }, view), 2)
    const threads = [...many, chat('x')]
    const groups = arrange({ projects, threads }, view)
    assert.deepStrictEqual(
      groups.map(({ project }) => project.name),
      ['work'],
    )
    assert.deepStrictEqual(ids(inOrder(groups)), ['3'])
    assert.deepStrictEqual(arrange({ projects, threads }, { ...view, filter: 'nope' }), [])
  })

  it('shows Scratch last, once there is a chat in it', () => {
    const projects = [
      { id: SCRATCH, name: 'Scratch', path: '/scratch', allowed: [] },
      { id: ProjectId.make('p'), name: 'app', path: '/app', allowed: [] },
    ]
    assert.deepStrictEqual(
      shownProjects(projects, []).map(({ name }) => name),
      ['app'],
    )
    assert.deepStrictEqual(
      shownProjects(projects, [{ ...chat('a'), projectId: SCRATCH }]).map(({ name }) => name),
      ['app', 'Scratch'],
    )
  })

  it('goes round the ends', () => {
    const threads = [chat('a'), chat('b')]
    assert.strictEqual(neighbour(threads, 'b', 1)?.id, 'a')
    assert.strictEqual(neighbour(threads, 'a', -1)?.id, 'b')
    assert.strictEqual(neighbour(threads, null, 1)?.id, 'a')
    assert.strictEqual(neighbour(threads, 'home', -1)?.id, 'b')
    assert.isUndefined(neighbour([], null, 1))
  })

  it('goes to who waits longest for an answer, then to what is unread, but not to the open one', () => {
    const threads = [
      chat('u', { unread: 5 }),
      chat('new', waiting(9)),
      chat('old', waiting(3)),
      chat('v', { unread: 1 }),
    ]
    assert.strictEqual(nextNeeding(threads, null), 'old')
    assert.strictEqual(nextNeeding(threads, 'old'), 'new')
    const read = threads.filter(({ state }) => state._tag === 'Idle')
    assert.strictEqual(nextNeeding(read, null), 'v')
    assert.strictEqual(nextNeeding(read, 'v'), 'u')
    assert.isUndefined(nextNeeding([chat('a')], null))
  })
})

it('knows the arrows of a shortcut', () => {
  const event = { key: 'ArrowDown', code: 'ArrowDown', metaKey: true, ctrlKey: false, shiftKey: false, altKey: true }
  assert.isTrue(isPressed(event, '⌘⌥↓', true))
  assert.isFalse(isPressed(event, '⌘⌥↑', true))
  assert.isFalse(isPressed({ ...event, altKey: false }, '⌘⌥↓', true))
})

it('goes by the letter that is typed, and by the key where that types something else', () => {
  const event = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }
  // Dvorak has its x where others have b.
  assert.isFalse(isPressed({ ...event, key: 'x', code: 'KeyB' }, '⌘B', true))
  assert.isTrue(isPressed({ ...event, key: 'f', code: 'KeyY' }, '⌘F', true))
  assert.isTrue(isPressed({ ...event, key: 'F', code: 'KeyY', shiftKey: true }, '⌘⇧F', true))
  assert.isTrue(isPressed({ ...event, key: 'и', code: 'KeyB' }, '⌘B', true))
  assert.isTrue(isPressed({ ...event, key: '&', code: 'Digit1' }, '⌘1', true))
  assert.isTrue(isPressed({ ...event, key: '†', code: 'KeyT', altKey: true }, '⌘⌥T', true))
})

it('gives no two commands the same shortcut', () => {
  const keys = globSync('src/renderer/**/*.{ts,tsx}').flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/\bkeys: '([^']+)'/g)].map(([, keys]) => keys),
  )
  assert.isAbove(keys.length, 20)
  assert.deepStrictEqual(
    keys.filter((one, at) => keys.indexOf(one) !== at),
    [],
  )
})
