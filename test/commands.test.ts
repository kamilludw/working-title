import { globSync, readFileSync } from 'node:fs'
import { assert, describe, it } from '@effect/vitest'
import {
  arrange,
  finishing,
  inOrder,
  inPalette,
  isAsNew,
  neighbour,
  nextAfter,
  nextNeeding,
  sharing,
  shownProjects,
} from '../src/renderer/chats.ts'
import { best, score } from '../src/renderer/fuzzy.ts'
import { type ChangedKeys, COMMANDS, changeKeys, problemWith, shortcutsWith } from '../src/shared/commands.ts'
import {
  ApprovalId,
  NEW_THREAD,
  ProjectId,
  QueuedId,
  SCRATCH,
  type Thread,
  ThreadId,
  UNSET,
} from '../src/shared/domain.ts'
import { acceleratorOf, isShortcut, written } from '../src/shared/shortcuts.ts'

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
  it('takes words in any order, and prefers the order given', () => {
    const first = (query: string, ...texts: ReadonlyArray<string>) => best(texts, query, (text) => text, 10)
    const [one, other] = ['src/github/queries.ts', 'src/queries/github.ts']
    assert.deepStrictEqual(first('github queries', other, one), [one, other])
    assert.deepStrictEqual(first('queries github', one, other), [other, one])
    assert.deepStrictEqual(first('gateway prices', 'How prices reach the gateway'), ['How prices reach the gateway'])
    // Whole words in another order say more than letters that happen to be in this one.
    const [loose, whole] = ['a great wait before special prices', 'prices of the gateway']
    assert.strictEqual(first('gate pri', loose, whole)[0], whole)
    assert.isNull(score('queries gitlab', one))
    // As they stand there comes before both words apart.
    assert.strictEqual(first('clean up', 'up and clean', 'clean it up', 'Then clean up')[0], 'Then clean up')
  })
})

describe('projects in the palette', () => {
  const project = (name: string, path: string) => ({ id: ProjectId.make(name), name, path, allowed: [] })
  it('are found by their name and folder, not by the folders above, which are the same for all', () => {
    const projects = ['api', 'app', 'docs', 'shop', 'site'].map((name) =>
      project(name, `/Users/kim/Documents/repos/${name}`),
    )
    const chats = ['Clean up the repo', 'Rename the user table', 'Write the docs']
    const all = [...projects.map((one) => inPalette(one).words), ...chats]
    const first = (query: string) => best(all, query, (words) => words, 50)[0]
    assert.strictEqual(first('repo'), 'Clean up the repo')
    assert.strictEqual(first('user'), 'Rename the user table')
    assert.strictEqual(first('docs'), 'docs')
    assert.strictEqual(inPalette(project('Shop', '/code/shop-web')).words, 'Shop shop-web')
  })
  it('say which folder they are in, or what theirs is when it has another name', () => {
    assert.strictEqual(inPalette(project('shop', '/Users/kim/code/shop')).detail, '~/code')
    assert.strictEqual(inPalette(project('shop', '/Users/kim/shop')).detail, '~')
    assert.strictEqual(inPalette(project('shop', '/srv/Users/kim/shop')).detail, '/srv/Users/kim')
    assert.strictEqual(inPalette(project('shop', '/Users/Shared/code/shop')).detail, '/Users/Shared/code')
    assert.strictEqual(inPalette(project('Shop', '/Users/kim/code/shop-web')).detail, '~/code/shop-web')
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
      unreadFrom: null,
      worked: null,
      state: { _tag: 'Idle' },
      background: [],
      timer: null,
      ...over,
    }) as Thread
  const waiting = (since: number): Partial<Thread> => ({
    state: { _tag: 'AwaitingApproval', since, approvalId: ApprovalId.make('a') },
  })
  const projects = home && work ? [home, work] : []
  const all = { closed: [], openArchives: [], filter: '' }
  const ids = (threads: ReadonlyArray<Thread>) => threads.map(({ id }) => id as string)

  it('are as new until something was sent or chosen that no new one starts with', () => {
    const unused: Partial<Thread> = {
      ...{ title: NEW_THREAD, providerThreadOf: null, queue: [], worktree: null },
      ...{ permission: 'edit', planning: false, settings: { ...UNSET, model: 'opus', effort: 'max' } },
    }
    assert.isTrue(isAsNew(chat('a', unused)))
    // Another model, or Fast that was switched on and off again.
    const normal = { ...UNSET, speed: 'standard', ultracode: false }
    assert.isTrue(isAsNew(chat('a', { ...unused, provider: 'claude', settings: normal })))
    assert.isTrue(isAsNew(chat('a', { ...unused, provider: 'codex', settings: { ...normal, speed: 'default' } })))
    const choices: ReadonlyArray<Partial<Thread>> = [
      { title: 'hello' },
      { pinned: true },
      { archived: true },
      { worktree: { path: '/x', base: null } },
      { permission: 'full' },
      { planning: true },
      { settings: { ...UNSET, speed: 'fast' } },
      { settings: { ...UNSET, ultracode: true } },
      { settings: { ...UNSET, effort: 'persistent' } },
    ]
    for (const chosen of choices) assert.isFalse(isAsNew(chat('a', { ...unused, ...chosen })), JSON.stringify(chosen))
  })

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

  it('goes on from a chat that is archived, but not to another project when its own is closed', () => {
    const threads = [chat('a'), chat('b')]
    assert.strictEqual(nextAfter(threads, ThreadId.make('b')), 'a')
    assert.isUndefined(nextAfter(threads, ThreadId.make('hidden')))
    assert.isUndefined(nextAfter([chat('a')], ThreadId.make('a')))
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

  it('goes to one whose local model is gone before what is unread, but after a question', () => {
    const state = { _tag: 'Running', retry: { _tag: 'Offline' } } as const
    const threads = [chat('unread', { unread: 1 }), chat('lost', { provider: 'local', state })]
    assert.strictEqual(nextNeeding(threads, null), 'lost')
    assert.strictEqual(nextNeeding(threads, 'lost'), 'unread')
    assert.strictEqual(nextNeeding([...threads, chat('asks', waiting(9))], null), 'asks')
  })

  it('goes through all whose local model is gone, as opening one doesn’t settle it, then to what is unread', () => {
    const state = { _tag: 'Running', retry: { _tag: 'Offline' } } as const
    const lost = ['one', 'two', 'three'].map((id) => chat(id, { provider: 'local', state }))
    const from = (threads: Parameters<typeof nextNeeding>[0]) =>
      [null, 'one', 'two', 'three'].map((opened) => nextNeeding(threads, opened))
    assert.deepEqual<unknown>(from([...lost, chat('unread', { unread: 1 })]), ['one', 'two', 'three', 'unread'])
    assert.deepEqual<unknown>(from(lost), ['one', 'two', 'three', 'one'])
    assert.isUndefined(nextNeeding(lost.slice(0, 1), 'one'))
  })

  describe('that are finished', () => {
    const at = (path: string) => ({ worktree: { path, base: 'main' }, queue: [] })
    const home = chat('home', { worktree: null, queue: [] })
    const own = chat('own', at('/w'))
    const among = (threads: ReadonlyArray<Thread>) => ({
      projects: [home.projectId, ProjectId.make('copy')].map((id, at) => {
        return { id, name: id, path: at === 0 ? '/home' : '/w', allowed: [] }
      }),
      threads,
    })
    it('lose their worktree, unless another chat needs it', () => {
      const removed = { _tag: 'Remove', path: '/w' } as const
      assert.deepStrictEqual(finishing(own, among([own, home, chat('other', at('/x'))]), new Set()), removed)
      assert.deepStrictEqual(
        finishing(own, among([own, chat('old', { ...at('/w'), archived: true })]), new Set()),
        removed,
      )
      assert.deepStrictEqual(finishing(own, among([own, chat('other', at('/w'))]), new Set()), {
        _tag: 'Archive',
        shared: true,
      })
      assert.deepStrictEqual(finishing(home, among([home, own]), new Set()), { _tag: 'Archive', shared: false })
    })
    it('share a worktree with the chats of a project that is there', () => {
      const there = chat('there', { ...home, id: ThreadId.make('there'), projectId: ProjectId.make('copy') })
      const all = among([own, home, there])
      assert.deepStrictEqual(finishing(own, all, new Set()), { _tag: 'Archive', shared: true })
      assert.deepStrictEqual(sharing(all, there.id), [own])
      assert.deepStrictEqual(sharing(all, home.id), [])
      assert.deepStrictEqual(sharing(all, ThreadId.make('gone')), [])
    })
    it('are not working, and have nothing left to send', () => {
      const busy = chat('busy', { ...at('/w'), state: { _tag: 'Starting' } })
      const queued = chat('queued', {
        ...at('/w'),
        queue: [{ id: QueuedId.make('q'), text: 'more', images: [] }],
      })
      assert.deepStrictEqual(
        [busy, queued].map((it) => finishing(it, among([it]), new Set())),
        [null, null],
      )
      const later = new Set([own.id])
      assert.isNull(finishing(own, among([own]), later))
      assert.isNotNull(finishing(home, among([home, own]), later))
      // Nor will they wake themselves.
      const wakes = (when: number | null) =>
        finishing(chat('wakes', { ...at('/w'), timer: { at: when } }), among([]), new Set())
      assert.deepStrictEqual([wakes(Date.now() + 60_000), wakes(null)], [null, null])
      assert.isNotNull(wakes(Date.now() - 60_000))
      // Not known yet.
      assert.isNull(finishing(own, among([own]), null))
    })
  })
})

describe('shortcuts', () => {
  const press = (key: string, code: string, ...held: ReadonlyArray<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>) => ({
    key,
    code,
    ...{ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
    ...Object.fromEntries(held.map((one) => [one, true])),
  })

  it('knows which keys were pressed', () => {
    const down = press('ArrowDown', 'ArrowDown', 'metaKey', 'altKey')
    assert.isTrue(isShortcut(down, '⌘⌥↓', true))
    assert.isFalse(isShortcut(down, '⌘⌥↑', true))
    assert.isFalse(isShortcut({ ...down, altKey: false }, '⌘⌥↓', true))
    assert.isTrue(isShortcut(press('s', 'KeyS'), 'S', true))
    assert.isTrue(isShortcut(press('k', 'KeyK', 'ctrlKey'), '⌘K', false))
    assert.isFalse(isShortcut(press('k', 'KeyK', 'metaKey'), undefined, true))
  })

  it('goes by the letter that is typed, and by the key where that types something else', () => {
    // Dvorak has its x where others have b.
    assert.isFalse(isShortcut(press('x', 'KeyB', 'metaKey'), '⌘B', true))
    assert.isTrue(isShortcut(press('f', 'KeyY', 'metaKey'), '⌘F', true))
    assert.isTrue(isShortcut(press('F', 'KeyY', 'metaKey', 'shiftKey'), '⌘⇧F', true))
    assert.isTrue(isShortcut(press('и', 'KeyB', 'metaKey'), '⌘B', true))
    assert.isTrue(isShortcut(press('&', 'Digit1', 'metaKey'), '⌘1', true))
    assert.isTrue(isShortcut(press('†', 'KeyT', 'metaKey', 'altKey'), '⌘⌥T', true))
  })

  it('writes them as the commands have them', () => {
    assert.strictEqual(written(press('ƒ', 'KeyF', 'altKey', 'shiftKey')), '⇧⌥F')
    assert.strictEqual(written(press('?', 'Slash', 'metaKey', 'shiftKey')), '⌘⇧?')
    assert.strictEqual(written(press('ArrowUp', 'ArrowUp', 'altKey', 'metaKey')), '⌘⌥↑')
    assert.strictEqual(written(press('F6', 'F6', 'shiftKey')), '⇧F6')
    assert.strictEqual(written(press('Backspace', 'Backspace')), '⌫')
    assert.isNull(written(press('Shift', 'ShiftLeft', 'shiftKey', 'metaKey')))
    // What ⌥ makes of a key is not what is on it.
    assert.strictEqual(written(press('Dead', 'KeyE', 'metaKey', 'altKey')), '⌘⌥E')
    assert.strictEqual(written(press('“', 'BracketLeft', 'metaKey', 'altKey')), '⌘⌥[')
    assert.isNull(written(press('Dead', 'Equal')))
    for (const { keys } of COMMANDS) if (keys) assert.match(keys, /^⌃?⌘?⇧?⌥?(?:F\d+|[^⌃⌘⇧⌥])$/u)
  })

  it('writes them for a menu', () => {
    assert.strictEqual(acceleratorOf('⌘,'), 'CmdOrCtrl+,')
    assert.strictEqual(acceleratorOf('⌃⌘⇧⌥↓'), 'Ctrl+CmdOrCtrl+Shift+Alt+Down')
    assert.strictEqual(acceleratorOf('⌘⇧+'), 'CmdOrCtrl+Shift+Plus')
    assert.isNull(acceleratorOf('⌘⌥«'))
    assert.isNull(acceleratorOf('⌘AudioVolumeUp'))
    assert.isNull(acceleratorOf(undefined))
  })

  it('changes, takes over, removes and resets keys', () => {
    const own = changeKeys({}, 'pin', '⌘⇧Y')
    assert.deepStrictEqual(own, { pin: '⌘⇧Y' })
    assert.strictEqual(shortcutsWith(own).pin, '⌘⇧Y')
    const taken = changeKeys(own, 'pin', '⌘J')
    assert.deepStrictEqual(taken, { pin: '⌘J', terminal: null })
    assert.isUndefined(shortcutsWith(taken).terminal)
    assert.deepStrictEqual(changeKeys(taken, 'terminal', '⌘J'), {})
    assert.deepStrictEqual(changeKeys(own, 'pin', null), {})
    assert.deepStrictEqual(changeKeys({}, 'terminal', null), { terminal: null })
    assert.deepStrictEqual(changeKeys({ terminal: null }, 'terminal', '⌘J'), {})
  })

  it('has the user’s keys go before new standard ones, and ignores commands it doesn’t know', () => {
    const changed: ChangedKeys = { archive: '⌘J', gone: '⌘K' }
    assert.strictEqual(shortcutsWith(changed).archive, '⌘J')
    assert.isUndefined(shortcutsWith(changed).terminal)
    assert.strictEqual(shortcutsWith(changed).palette, '⌘K')
  })

  it('says why keys can’t be had', () => {
    const why = (id: 'pin' | 'take-part' | 'terminal', keys: string) => {
      const problem = problemWith(id, keys, shortcutsWith({}))
      return problem?._tag === 'Taken' ? problem.by : (problem?.why ?? null)
    }
    assert.isNull(why('pin', '⌘⇧Y'))
    assert.isNull(why('pin', 'F7'))
    assert.isNull(why('pin', '⌘⌥←'))
    assert.isNull(why('take-part', 'X'))
    assert.isNull(why('take-part', '⌘⇧Y'))
    assert.isNull(why('terminal', '⌘J'))
    assert.strictEqual(why('pin', '⌘R'), 'The menu uses ⌘R.')
    assert.strictEqual(why('pin', '⌘J'), 'terminal')
    assert.strictEqual(why('pin', '⌘Q'), 'macOS uses ⌘Q.')
    for (const keys of ['⌘←', '⌥⌫', '⌘⏎', '⌘⇧↑', '⏎', '⇧⇥', '⌘⇧Space', '⌘⇧Q', '⌘⇧⌥Q', '⌘F5'])
      assert.strictEqual(why('pin', keys), `macOS uses ${keys}.`)
    assert.strictEqual(why('pin', '⌘0'), 'The menu uses ⌘0.')
    assert.strictEqual(why('pin', '⌘+'), 'The menu uses ⌘+.')
    assert.strictEqual(why('pin', '⌃C'), 'The terminal uses ⌃C.')
    assert.strictEqual(why('pin', 'X'), 'X types. Hold ⌘ too.')
    assert.strictEqual(why('pin', '⌥Z'), '⌥Z types. Hold ⌘ too.')
    assert.strictEqual(why('take-part', '↑'), 'macOS uses ↑.')
  })

  it('has no keys written in a tooltip, where they would stay when the user changes them', () => {
    const inTooltips = globSync('src/renderer/**/*.{ts,tsx}').flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/title="[^"]* ([^" ]+)"/g)].map(([, last]) => last),
    )
    assert.isNotEmpty(inTooltips)
    assert.deepStrictEqual(
      COMMANDS.filter(({ keys }) => inTooltips.includes(keys)),
      [],
    )
  })

  it('gives no two commands the same, and has them in one list', () => {
    const inFiles = (files: string) =>
      globSync(files).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/\bkeys: '([^']+)'/g)].map(([, keys]) => keys),
      )
    assert.deepStrictEqual(
      inFiles('src/renderer/**/*.{ts,tsx}').filter((keys) => keys !== '⌘1–9'),
      [],
    )
    const keys = inFiles('src/shared/commands.ts')
    assert.isAbove(keys.length, 20)
    assert.deepStrictEqual(
      keys.filter((one, at) => keys.indexOf(one) !== at),
      [],
    )
  })
})
