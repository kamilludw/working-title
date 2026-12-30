import { undo } from '@codemirror/commands'
import { SearchQuery } from '@codemirror/search'
import { EditorState, Text, type TransactionSpec } from '@codemirror/state'
import { RegistryContext } from '@effect/atom-react'
import { assert, describe, it } from '@effect/vitest'
import { Layer, Result, Stream } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, vi } from 'vitest'
import { askNow } from '../src/renderer/again.ts'
import { Backend } from '../src/renderer/backend.ts'
import { indentationOf } from '../src/renderer/editor.ts'
import { countOf } from '../src/renderer/editorFind.ts'
import {
  baseOf,
  bufferOf,
  isUnsaved,
  keepMine,
  meet,
  restored,
  saved,
  takeTheirs,
} from '../src/renderer/files/buffer.ts'
import { SearchResults } from '../src/renderer/files/FileSearch.tsx'
import { makeFinder, parseLocation, partShown } from '../src/renderer/files/find.ts'
import {
  candidates,
  fileIn,
  relativeTo,
  shorten,
  writtenAt,
  writtenBy,
  writtenNamed,
} from '../src/renderer/files/links.ts'
import {
  bufferAtom,
  expandedAtom,
  forgetFiles,
  inHalf,
  moveFiles,
  previewAtom,
  queryAtom,
  searchAtom,
  tabsAtom,
  unsavedIn,
  unsavedInAtom,
  unsavedOnlyIn,
} from '../src/renderer/files/state.ts'
import {
  allOpen,
  close,
  foldersAbove,
  folderToTell,
  forget,
  halvesOf,
  move,
  NO_TABS,
  show,
  showBeside,
  switchHalf,
  type Tabs,
} from '../src/renderer/files/tabs.ts'
import { type FileChange, type Item, ItemId, ProjectId, ThreadId } from '../src/shared/domain.ts'
import { matchIn } from '../src/shared/edits.ts'
import { FileVersion, NO_STYLE } from '../src/shared/rpc/files.ts'

const v = (text: string) => FileVersion.make(text)
const apply = (state: EditorState, spec: TransactionSpec | null) => (spec === null ? state : state.update(spec).state)
const typed = (state: EditorState, insert: string) => state.update({ changes: { from: 0, insert } }).state

describe('unsaved text', () => {
  const start = bufferOf('a.ts', { text: 'one\ntwo\n', version: v('1'), style: NO_STYLE })

  it('is found in both halves, and only in the folder that is asked for', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    const registry = AtomRegistry.make()
    registry.set(tabsAtom('/shop-a'), showBeside(show(show(NO_TABS, 'left.ts'), 'saved.ts'), 'src/right.ts'))
    for (const path of ['/shop-a/left.ts', '/shop-a/src/right.ts', '/shop/other.ts'])
      registry.set(bufferAtom(path), typed(start, 'my '))
    registry.set(bufferAtom('/shop-a/saved.ts'), start)
    registry.set(tabsAtom('/shop'), show(NO_TABS, 'other.ts'))
    assert.deepStrictEqual([...unsavedIn(registry, '/shop-a')].sort(), ['left.ts', 'src/right.ts'])
    registry.set(bufferAtom('/shop-a/left.ts'), null)
    assert.deepStrictEqual(unsavedIn(registry, '/shop-a'), ['src/right.ts'])
  })

  it('is told anew while files are typed in, saved and closed, in both halves', () => {
    const registry = AtomRegistry.make()
    registry.set(tabsAtom('/live'), showBeside(show(NO_TABS, 'left.ts'), 'right.ts'))
    for (const path of ['/live/left.ts', '/live/right.ts']) registry.set(bufferAtom(path), start)
    const told: Array<ReadonlyArray<string>> = []
    registry.subscribe(unsavedInAtom('/live'), (paths) => told.push([...paths].sort()), { immediate: true })
    const mine = typed(start, 'my ')
    registry.set(bufferAtom('/live/left.ts'), mine)
    registry.set(bufferAtom('/live/right.ts'), typed(start, 'my '))
    registry.set(bufferAtom('/live/left.ts'), apply(mine, saved(mine, mine, v('2'))))
    registry.set(bufferAtom('/live/right.ts'), null)
    assert.deepStrictEqual(told, [[], ['left.ts'], ['left.ts', 'right.ts'], ['right.ts'], []])
  })

  it('follows the disk while untouched, with the cursor where it was', () => {
    const there = start.update({ selection: { anchor: 5 } }).state
    const now = apply(there, meet(there, { text: 'zero\none\ntwo\n', version: v('2'), style: NO_STYLE }))
    assert.strictEqual(now.doc.toString(), 'zero\none\ntwo\n')
    assert.strictEqual(now.selection.main.head, 10)
    assert.isFalse(isUnsaved(now))
    assert.isFalse(undo({ state: now, dispatch: () => {} }))
  })

  it('waits for the user when somebody else changed the file', () => {
    const mine = typed(start, 'my ')
    const theirs = { text: 'agent\n', version: v('2'), style: NO_STYLE }
    const asked = apply(mine, meet(mine, theirs))
    assert.strictEqual(asked.doc.toString(), 'my one\ntwo\n')
    assert.deepStrictEqual(baseOf(asked).theirs, theirs)
    // Saving now would still be refused.
    assert.strictEqual(baseOf(asked).version, v('1'))

    const kept = apply(asked, keepMine(theirs))
    assert.isTrue(isUnsaved(kept))
    assert.strictEqual(baseOf(kept).version, v('2'))
    assert.isNull(meet(kept, theirs))

    let taken = apply(asked, takeTheirs(asked, theirs))
    assert.isFalse(isUnsaved(taken))
    undo({ state: taken, dispatch: (transaction) => (taken = transaction.state) })
    assert.strictEqual(taken.doc.toString(), 'my one\ntwo\n')
    assert.isTrue(isUnsaved(taken))

    // The agent took its change back.
    assert.isNull(baseOf(apply(asked, meet(asked, { text: 'one\ntwo\n', version: v('1'), style: NO_STYLE }))).theirs)
  })

  it('is saved as it was sent, also when the user typed on', () => {
    const sent = typed(start, 'a')
    const later = typed(sent, 'b')
    const now = apply(later, saved(later, sent, v('2')))
    assert.isTrue(isUnsaved(now))
    assert.isNull(meet(now, { text: sent.doc.toString(), version: v('2'), style: NO_STYLE }))
    assert.isFalse(isUnsaved(apply(sent, meet(sent, { text: sent.doc.toString(), version: v('2'), style: NO_STYLE }))))
  })

  it('comes back after a restart', () => {
    const back = restored('a.ts', { text: 'mine', version: v('1'), style: NO_STYLE })
    assert.isTrue(isUnsaved(back))
    const same = apply(back, meet(back, { text: 'one', version: v('1'), style: NO_STYLE }))
    assert.isTrue(isUnsaved(same))
    assert.isNull(baseOf(same).theirs)
    assert.isNotNull(baseOf(apply(back, meet(back, { text: 'two', version: v('2'), style: NO_STYLE }))).theirs)
    assert.isFalse(isUnsaved(apply(back, meet(back, { text: 'mine', version: v('2'), style: NO_STYLE }))))
  })

  it('keeps odd line endings', () => {
    assert.strictEqual(
      bufferOf('a', { text: 'a\r\nb\nc\rd', version: v('1'), style: NO_STYLE }).doc.toString(),
      'a\r\nb\nc\rd',
    )
  })
})

describe('what is kept of the files of a folder', () => {
  const start = bufferOf('a.ts', { text: 'one\n', version: v('1'), style: NO_STYLE })
  const draft = (text: string) => JSON.stringify({ text, version: '1', style: NO_STYLE })
  const storage = (kept: Record<string, string>) => {
    const all = new Map(Object.entries(kept))
    vi.stubGlobal('window', { bridge: { flushStorage: () => {} } })
    vi.stubGlobal('localStorage', {
      get length() {
        return all.size
      },
      key: (at: number) => [...all.keys()][at] ?? null,
      getItem: (key: string) => all.get(key) ?? null,
      setItem: (key: string, text: string) => all.set(key, text),
      removeItem: (key: string) => all.delete(key),
    })
    return all
  }
  afterEach(() => vi.useRealTimers())

  it('goes along when a project gets another folder', () => {
    vi.useFakeTimers()
    const tabs = JSON.stringify(show(show(NO_TABS, 'a.ts'), 'src/b.csv'))
    const kept = storage({
      'files-/m/shop': tabs,
      'folders-/m/shop': '["src"]',
      'unsaved-/m/shop/a.ts': draft('mine'),
      'drawn-right-/m/shop/src/b.csv': 'false',
      'files-/m/shop-old': tabs,
      'unsaved-/m/shop-old/a.ts': draft('old'),
      'drawn-left-/m/shop-old/a.md': 'true',
      'draft-/m/shop': 'x',
    })
    const registry = AtomRegistry.make()
    // Not written yet, with a history.
    registry.set(bufferAtom('/m/shop/src/b.csv'), typed(start, 'typed '))
    // As whoever draws first does.
    assert.isNull(registry.get(bufferAtom('/m/store/a.ts')))
    assert.strictEqual(registry.get(tabsAtom('/m/store')), NO_TABS)

    moveFiles(registry, '/m/shop', '/m/store', [])
    assert.deepStrictEqual([...unsavedIn(registry, '/m/store')].sort(), ['a.ts', 'src/b.csv'])
    assert.strictEqual(registry.get(tabsAtom('/m/store')).shown, 'src/b.csv')
    assert.deepStrictEqual(registry.get(expandedAtom('/m/store')), ['src'])
    assert.isFalse(registry.get(previewAtom(inHalf('right', '/m/store/src/b.csv'))))
    let back = registry.get(bufferAtom('/m/store/src/b.csv')) as EditorState
    undo({ state: back, dispatch: (transaction) => (back = transaction.state) })
    assert.strictEqual(back.doc.toString(), 'one\n')
    vi.advanceTimersByTime(2_000)
    assert.deepStrictEqual([...kept.keys()].sort(), [
      'draft-/m/shop',
      'drawn-left-/m/shop-old/a.md',
      'drawn-right-/m/store/src/b.csv',
      'files-/m/shop-old',
      'files-/m/store',
      'folders-/m/store',
      'unsaved-/m/shop-old/a.ts',
      'unsaved-/m/store/a.ts',
      'unsaved-/m/store/src/b.csv',
    ])
  })

  it('stays with a worktree in a project that gets another folder', () => {
    vi.useFakeTimers()
    const tree = '/p/shop/.claude/worktrees/x'
    const its = {
      [`files-${tree}`]: JSON.stringify(show(NO_TABS, 'a.ts')),
      [`folders-${tree}`]: '["src"]',
      [`unsaved-${tree}/a.ts`]: draft('mine'),
      [`drawn-left-${tree}/a.md`]: 'true',
    }
    const kept = storage({ ...its, 'files-/p/shop': JSON.stringify(show(NO_TABS, 'b.ts')) })
    const registry = AtomRegistry.make()
    // Another project can be around this one.
    moveFiles(registry, '/p/shop', '/p/Shop', [tree, '/p'])
    vi.advanceTimersByTime(2_000)
    assert.deepStrictEqual(Object.fromEntries(kept), {
      ...its,
      'files-/p/Shop': JSON.stringify(show(NO_TABS, 'b.ts')),
    })
    assert.deepStrictEqual(unsavedIn(registry, tree), ['a.ts'])
  })

  it('goes with a deleted project, unless another one has the folder too', () => {
    vi.useFakeTimers()
    const others = {
      'files-/o/shop-api': JSON.stringify(show(NO_TABS, 'a.ts')),
      'unsaved-/o/shop-api/a.ts': draft('neighbour'),
      'files-/o/shop/api': JSON.stringify(show(NO_TABS, 'a.ts')),
      'folders-/o/shop/api': '["src"]',
      'unsaved-/o/shop/api/a.ts': draft('inside'),
      'drawn-left-/o/shop/api/a.md': 'true',
    }
    const kept = storage({
      ...others,
      'files-/o/shop': JSON.stringify(show(NO_TABS, 'b.ts')),
      'folders-/o/shop': '["src"]',
      'unsaved-/o/shop/a.ts': draft('without a tab'),
      'drawn-left-/o/shop/a.md': 'true',
    })
    const registry = AtomRegistry.make()
    // Written in a moment, unless that is called off.
    registry.set(bufferAtom('/o/shop/b.ts'), typed(start, 'typed '))
    const gone = [registry, ['/o/shop'], ['/o/shop-api', '/o/shop/api']] as const
    assert.deepStrictEqual(unsavedOnlyIn(...gone).toSorted(), ['/o/shop/a.ts', '/o/shop/b.ts'])
    forgetFiles(...gone)
    vi.advanceTimersByTime(2_000)
    assert.deepStrictEqual(Object.fromEntries(kept), others)
    assert.isNull(registry.get(bufferAtom('/o/shop/a.ts')))
    assert.strictEqual(registry.get(tabsAtom('/o/shop')), NO_TABS)
    assert.deepStrictEqual(unsavedOnlyIn(...gone), [])
  })

  it('leaves text that is unsaved there already, and the old one where it was', () => {
    vi.useFakeTimers()
    const kept = storage({
      'files-/n/shop': JSON.stringify(show(show(NO_TABS, 'b.ts'), 'a.ts')),
      'unsaved-/n/shop/a.ts': draft('old'),
      'unsaved-/n/shop/b.ts': draft('mine'),
      'files-/n/Shop': JSON.stringify(show(NO_TABS, 'a.ts')),
      'unsaved-/n/Shop/a.ts': draft('new'),
    })
    const registry = AtomRegistry.make()
    moveFiles(registry, '/n/shop', '/n/Shop', [])
    vi.advanceTimersByTime(2_000)
    assert.strictEqual(registry.get(bufferAtom('/n/Shop/a.ts'))?.doc.toString(), 'new')
    assert.strictEqual(kept.get('unsaved-/n/shop/a.ts'), draft('old'))
    // It has a tab, or nobody would know of it.
    assert.deepStrictEqual(unsavedIn(registry, '/n/Shop'), ['a.ts', 'b.ts'])
    assert.isFalse(kept.has('unsaved-/n/shop/b.ts') || kept.has('files-/n/shop'))
  })
})

describe('a result of a search', () => {
  /** What is selected, with its line, after a click on a result that was once in that line. */
  const found = (text: string, line: number, shown: Parameters<typeof partShown>[2]) => {
    const doc = Text.of(text.split('\n'))
    const part = partShown(doc, line, shown)
    return part && `${doc.lineAt(part.from).number} ${doc.sliceString(part.from, part.to)}`
  }
  const cost = matchIn('a', 2, '  sum(cost)', [[6, 10]])

  it('is found where it is now', () => {
    assert.strictEqual(found('a\n  sum(cost)\nb', 2, cost), '2 cost')
    assert.strictEqual(found('new\nnew\na\n\tsum(cost)\nb', 2, cost), '4 cost')
    assert.strictEqual(found('sum(cost)', 9, cost), '1 cost')
    // The nearest, but before all one that is the same.
    assert.strictEqual(found('sum(cost)\nx\nsum(cost) + 1\nx\nx\nsum(cost)', 4, cost), '6 cost')
    assert.strictEqual(found('a\nb\nsum(cost) + 1', 2, cost), '3 cost')
    assert.isNull(found('a\nb', 2, cost))
  })

  it('can be far into a long line', () => {
    const long = `  ${'x'.repeat(1_000)}cost${'y'.repeat(1_000)}`
    const shown = matchIn('a', 1, long, [[1_002, 1_006]])
    assert.strictEqual(found(`\n${long}`, 1, shown), '2 cost')
  })
})

it('indentation is what the file mostly uses', () => {
  assert.strictEqual(indentationOf('a\n\tb\n\tc\n', 'a.ts'), '\t')
  assert.strictEqual(indentationOf('a:\n    b\n        c\nd:\n    e\n', 'a.ts'), '    ')
  assert.strictEqual(indentationOf('{\n  "a": {\n    "b": 1\n  }\n}', 'a.ts'), '  ')
  assert.strictEqual(indentationOf('/**\n * x\n */\n', 'a.ts'), '  ')
  assert.strictEqual(indentationOf('def a():\n  b\n', '/w/a.py'), '  ')
})
it.each([
  ['a.go', '\t'],
  ['Makefile', '\t'],
  ['rules.mk', '\t'],
  ['a.py', '    '],
  ['src/a.rs', '    '],
  ['a.php', '    '],
  ['A.java', '    '],
  ['a.ts', '  '],
  ['go', '  '],
])('a new %s gets the indentation of its language', (path, unit) =>
  assert.strictEqual(indentationOf('', `/w.py/${path}`), unit),
)

it('tabs open, close and follow a rename', () => {
  const three = ['src/a', 'src/b', 'c'].reduce(show, NO_TABS)
  assert.deepStrictEqual(three, { open: ['src/a', 'src/b', 'c'], shown: 'c', recent: ['c', 'src/b', 'src/a'] })
  assert.strictEqual(close(three, 'c').shown, 'src/b')
  assert.strictEqual(close(show(three, 'src/a'), 'src/a').shown, 'src/b')
  assert.strictEqual(close(three, 'src/a').shown, 'c')
  assert.deepStrictEqual(move(three, 'src', 'lib').open, ['lib/a', 'lib/b', 'c'])
  assert.deepStrictEqual(move(three, 'c', 'src/a').open, ['src/a', 'src/b'])
  assert.deepStrictEqual(foldersAbove('a/b/c.ts'), ['a', 'a/b'])
})

it('tabs of the same name are told apart by the nearest folder that differs', () => {
  const told = (...open: ReadonlyArray<string>) => open.map((path) => folderToTell(path, open))
  assert.deepStrictEqual(told('packages/pricing/src/index.ts', 'apps/gateway/src/index.ts'), ['pricing', 'gateway'])
  assert.deepStrictEqual(told('src/a.ts', 'test/a.ts', 'a.ts'), ['src', 'test', ''])
  assert.deepStrictEqual(told('x/src/a.ts', 'src/a.ts'), ['x', 'src'])
  // No single one will do for the first.
  assert.deepStrictEqual(told('a/x/i.ts', 'a/y/i.ts', 'b/x/i.ts'), ['a/x', 'y', 'b'])
})

describe('two halves', () => {
  /** Say `a b* | c`: the shown file of each half, and a star at the half that the user works in. */
  const drawn = (tabs: Tabs) =>
    halvesOf(tabs)
      .map(({ isActive, open, shown }) => `${open.join(' ')}: ${shown}${isActive ? '*' : ''}`)
      .join(' | ')
  const two = ['a', 'b'].reduce(show, NO_TABS)

  it('open on the right, and what opens next goes where the user is', () => {
    const split = showBeside(two, 'b')
    assert.strictEqual(drawn(split), 'a b: b | b: b*')
    assert.strictEqual(drawn(show(split, 'c')), 'a b: b | b c: c*')
    assert.strictEqual(drawn(show(switchHalf(split), 'c')), 'a b c: c* | b: b')
    // From the right half, beside is the left one.
    assert.strictEqual(drawn(showBeside(split, 'a')), 'a b: a* | b: b')
    assert.deepStrictEqual(allOpen(split), ['b', 'a'])
    assert.strictEqual(drawn(showBeside(NO_TABS, 'a')), 'a: a*')
    assert.strictEqual(switchHalf(two), two)
  })

  it('end with the last file of one', () => {
    const split = showBeside(two, 'c')
    assert.strictEqual(drawn(close(split, 'c')), 'a b: b*')
    const right = close(close(switchHalf(split), 'a'), 'b')
    assert.strictEqual(drawn(right), 'c: c*')
    // It is still the same half, so that nothing in it starts again.
    assert.strictEqual(halvesOf(right)[0]?.side, 'right')
    assert.strictEqual(drawn(showBeside(right, 'd')), 'c: c | d: d*')
    assert.deepStrictEqual(halvesOf(close(right, 'c')), [])
  })

  it('both follow a file that moves or goes', () => {
    const split = showBeside(['src/a', 'b'].reduce(show, NO_TABS), 'src/a')
    assert.strictEqual(drawn(move(split, 'src', 'lib')), 'lib/a b: b | lib/a: lib/a*')
    assert.strictEqual(drawn(forget(split, 'src/a')), 'b: b*')
    assert.strictEqual(drawn(forget(showBeside(two, 'c'), 'b')), 'a: a | c: c*')
  })
})

describe('finding files', () => {
  const files = [
    'README.md',
    'src/backend/Threads.ts',
    'src/renderer/ThreadView.tsx',
    'test/Threads.test.ts',
    'docs/threads/x.md',
  ]
  it('prefers names, then what was open', () => {
    const find = makeFinder(files, ['test/Threads.test.ts', 'gone.ts'])
    assert.deepStrictEqual(find('').slice(0, 2), ['test/Threads.test.ts', 'README.md'])
    assert.strictEqual(find('threadview')[0], 'src/renderer/ThreadView.tsx')
    assert.strictEqual(find('back threads')[0], 'src/backend/Threads.ts')
    assert.strictEqual(find('threads')[0], 'test/Threads.test.ts')
    assert.strictEqual(find('docs/x')[0], 'docs/threads/x.md')
    assert.strictEqual(makeFinder(files, [])('threads')[0], 'src/backend/Threads.ts')
    assert.deepStrictEqual(find('zzz'), [])
    assert.strictEqual(find('readme')[0], 'README.md')
  })

  it('takes words in any order, also while they are typed and deleted', () => {
    const more = [...files, 'apps/gateway/package.json', 'packages/gateway/src/index.ts', 'package.json']
    const find = makeFinder(more, [])
    assert.deepStrictEqual(find('threads backend'), ['src/backend/Threads.ts'])
    for (const query of ['gateway package', 'gateway package '])
      assert.strictEqual(find(query)[0], 'apps/gateway/package.json', query)
    assert.strictEqual(find('package gateway')[1], 'apps/gateway/package.json')
    assert.deepStrictEqual(find('gateway nothing'), [])
    const typed = 'package gateway'
    const steps = Array.from(typed, (_, at) => typed.slice(0, at + 1))
    for (const query of [...steps, ...steps.toReversed(), 'ga ck', 'gack', 'ga  ck'])
      assert.deepStrictEqual(find(query), makeFinder(more, [])(query), query)
  })

  it('takes no longer than a frame or two with 50,000 files', () => {
    const many = Array.from(
      { length: 50_000 },
      (_, n) => `packages/app-${n % 97}/src/components/feature${n}/Button${n}.tsx`,
    )
    const find = makeFinder(many, [])
    for (const query of [
      'b',
      'bu',
      'but',
      'button4',
      'button49',
      'button49999',
      'src/components',
      'button app compo',
    ]) {
      const start = process.cpuUsage()
      const found = find(query)
      const took = process.cpuUsage(start).user / 1000
      if (process.env.TIMES) console.log(query, took.toFixed(1))
      assert.isAbove(found.length, 0)
      // Generous, and of its own processor time: other programs run at the same time.
      assert.isBelow(took, 400)
    }
  })

  it('reads line numbers', () => {
    assert.deepStrictEqual(parseLocation('a/b.ts:12'), { path: 'a/b.ts', line: 12 })
    assert.deepStrictEqual(parseLocation('a/b.ts:12:3'), { path: 'a/b.ts', line: 12 })
    assert.deepStrictEqual(parseLocation('a/b.ts:12-20'), { path: 'a/b.ts', line: 12 })
    for (const lines of ['12–20', '12,14,20', '12-20,30'])
      assert.deepStrictEqual(parseLocation(`a/b.ts:${lines}`), { path: 'a/b.ts', line: 12 })
    // On the way to a number.
    for (const started of ['12,', '12-', '12:'])
      assert.deepStrictEqual(parseLocation(`a/b.ts:${started}`), { path: 'a/b.ts', line: 12 })
    assert.deepStrictEqual(parseLocation('a/b.ts:'), { path: 'a/b.ts', line: undefined })
    assert.deepStrictEqual(parseLocation('a/b.ts'), { path: 'a/b.ts', line: undefined })
  })
})

describe('paths in an agent’s text', () => {
  it('are told from other code', () => {
    const at = (text: string) => {
      const found = fileIn('/w/shop', text)
      return found && `${found.path}${found.line ? `:${found.line}` : ''}`
    }
    assert.strictEqual(at('src/a.ts:12'), 'src/a.ts:12')
    assert.deepStrictEqual(fileIn('/w/My work/shop', '/w/My work/shop/src/a.ts:12'), { path: 'src/a.ts', line: 12 })
    assert.isNull(at('src/my notes.md'))
    assert.deepStrictEqual(fileIn('/w/shop', 'src/my notes (2).md', true), {
      path: 'src/my notes (2).md',
      line: undefined,
    })
    assert.strictEqual(at('./src/../src/a.ts'), 'src/a.ts')
    assert.strictEqual(at('/w/shop/app/[id]/(group)/page.tsx'), 'app/[id]/(group)/page.tsx')
    assert.strictEqual(at('package.json'), 'package.json')
    assert.strictEqual(at('Dockerfile'), 'Dockerfile')
    assert.strictEqual(at('.github/workflows/ci.yml'), '.github/workflows/ci.yml')
    assert.strictEqual(at('src/a.ts:1,3'), 'src/a.ts:1')
    assert.strictEqual(at('src/a.ts:12–20'), 'src/a.ts:12')
    assert.strictEqual(at('.env'), '.env')
    assert.strictEqual(at('man/shop.1'), 'man/shop.1')
    for (const text of [
      '/etc/hosts',
      '../other/a.ts',
      'and/or',
      'origin/main',
      'items.map',
      'cat src/a.ts',
      'src/*.ts',
      'https://x.dev/a.ts',
      'src/',
      'a/b.render()',
      'src/{a,b}.ts:3',
      '0.5',
      'v22.6',
      '10.0.0.1:80',
      '.ts',
      '.json',
      '/',
      '',
    ])
      assert.isNull(at(text), text)
  })

  it('from the home folder count as what they stand for', () => {
    assert.strictEqual(fileIn('/Users/ana/shop', '~/shop/src/a.ts')?.path, 'src/a.ts')
    assert.isNull(fileIn('/Users/ana/shop', '~/other.md'))
    assert.isNull(fileIn('/w/shop', '~/other.md', true))
  })

  describe('of files that were written elsewhere', () => {
    const threadId = ThreadId.make('t')
    const change = (id: string, path: string, kind: FileChange['kind'] = 'add', status: Item['status'] = 'completed') =>
      ({
        id: ItemId.make(id),
        status,
        content: {
          _tag: 'FileChange',
          changes: [
            { path: 'src/a.ts', kind: 'update', diff: '' },
            { path, kind, diff: '' },
          ],
        },
      }) satisfies Item
    const folder = '/Users/ana/shop'
    const at = (items: ReadonlyArray<Item>, text: string) => writtenAt(writtenBy(items, threadId), folder, text)
    const of = (id: string) => ({ threadId, itemId: ItemId.make(id), index: 1 })

    it('are known however they are said', () => {
      const items = [change('1', '/tmp/queues.md'), change('2', '/Users/ana/Desktop/queues.md')]
      assert.deepStrictEqual(at(items, '/tmp/queues.md'), { path: '/tmp/queues.md', of: of('1') })
      assert.deepStrictEqual(at(items, '/tmp/x/../queues.md:12')?.of, of('1'))
      for (const text of ['~/Desktop/queues.md', '../Desktop/queues.md', '/Users/ana/Desktop/queues.md'])
        assert.deepStrictEqual(at(items, text), { path: '/Users/ana/Desktop/queues.md', of: of('2') }, text)
      for (const text of ['/etc/hosts', '~/other.md', 'queues.md', 'src/a.ts', '']) assert.isNull(at(items, text), text)
      assert.deepStrictEqual(writtenNamed(writtenBy(items, threadId), folder, 'queues.md'), of('2'))
      assert.isNull(writtenNamed(writtenBy(items, threadId), folder, 'other.md'))
    })
    it('are gone when the change failed or a later one deleted them', () => {
      const path = '/tmp/queues.md'
      assert.isNull(at([change('1', path, 'add', 'failed')], path))
      assert.isNull(at([change('1', path), change('2', path, 'delete')], path))
      assert.deepStrictEqual(at([change('1', path), change('2', path, 'delete', 'failed')], path)?.of, of('1'))
      // Written again, it is the newest.
      const items = [change('1', path), change('2', '/var/queues.md'), change('3', path, 'update')]
      assert.deepStrictEqual(writtenNamed(writtenBy(items, threadId), folder, 'queues.md'), of('3'))
    })
    it('are never those of the folder', () => {
      const items = [change('1', `${folder}/notes.md`)]
      assert.isNull(at(items, 'notes.md'))
      assert.isNull(at(items, '~/shop/notes.md'))
      assert.isNull(writtenNamed(writtenBy(items, threadId), folder, 'notes.md'))
    })
  })

  it('find the file they mean', () => {
    const files = ['src/a.ts', 'lib/a.ts', 'src/b.ts']
    assert.deepStrictEqual(candidates(files, 'b.ts'), ['src/b.ts'])
    assert.deepStrictEqual(candidates(files, 'a.ts'), ['src/a.ts', 'lib/a.ts'])
    assert.deepStrictEqual(candidates(files, 'src/a.ts'), ['src/a.ts'])
    assert.deepStrictEqual(candidates(files, 'dist/a.js'), ['dist/a.js'])
    assert.strictEqual(relativeTo('/w', '/w/a//b/./c'), 'a/b/c')
  })
})

describe('short paths', () => {
  it.each([
    ['Read /code/shop/src/a.ts', 'Read src/a.ts'],
    ['Changed /code/shop/a.ts, /code/shop/b.ts', 'Changed a.ts, b.ts'],
    ['cat "/code/shop/my file"', 'cat "my file"'],
    ['Read /code/shop-old/a.ts', 'Read /code/shop-old/a.ts'],
    ['Read /backup/code/shop/a.ts', 'Read /backup/code/shop/a.ts'],
  ])('%s', (text, short) => assert.strictEqual(shorten('/code/shop', text), short))
  it('starts with ~ in the home folder that the chat’s folder is in', () => {
    const home = (text: string) => shorten('/Users/kim/code/shop', text)
    assert.strictEqual(
      home('Changed /Users/kim/.agents/a.md, /Users/kim/code/shop/b.ts'),
      'Changed ~/.agents/a.md, b.ts',
    )
    assert.strictEqual(home('/Users/sam/a.md x/Users/kim/a.md'), '/Users/sam/a.md x/Users/kim/a.md')
  })
  it('is the whole path without a folder', () => assert.strictEqual(shorten('', 'Read /a/b'), 'Read /a/b'))
})

it('searches again once the folder is there, and says until then that it is gone', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  const place = { projectId: ProjectId.make('p'), threadId: null }
  const match = { path: 'a.ts', line: 1, column: 1, text: 'one', ranges: [[0, 3]] }
  let isThere = false
  let asked = 0
  const client = () =>
    Stream.suspend(() => {
      asked++
      return isThere
        ? Stream.concat(Stream.succeed(Result.succeed({ matches: [match], capped: false })), Stream.never)
        : Stream.fail(new Error('The folder is gone.'))
    })
  const registry = AtomRegistry.make({
    initialValues: [
      [
        Backend.runtime.layer,
        Layer.succeed(Backend, ((name: string) => (name === 'WatchSearch' ? client() : Stream.never)) as never),
      ],
    ],
  })
  registry.set(queryAtom, 'one')
  registry.mount(searchAtom(place))
  const shown = () =>
    renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(SearchResults, { place })))
  assert.include(shown(), 'Searching…')
  await vi.advanceTimersByTimeAsync(1_000)
  assert.include(shown(), 'The folder is gone.')
  // Without a flicker each time that it asks.
  askNow()
  await vi.advanceTimersByTimeAsync(100)
  assert.isTrue(registry.get(searchAtom(place)).waiting)
  assert.include(shown(), 'The folder is gone.')
  await vi.advanceTimersByTimeAsync(1_000)
  assert.strictEqual(asked, 2)
  isThere = true
  await vi.advanceTimersByTimeAsync(10_000)
  assert.include(shown(), '1 line in 1 file')
  registry.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('counting what the editor finds', () => {
  const count = (search: string, selected: readonly [number, number] = [0, 0], over = {}) =>
    countOf(
      EditorState.create({ doc: 'cat Cat concat\ncat', selection: { anchor: selected[0], head: selected[1] } }),
      new SearchQuery({ search, ...over }),
    )
  it('says which one is selected, and how many there are', () => {
    assert.strictEqual(count(''), '')
    assert.strictEqual(count('dog'), 'None')
    assert.strictEqual(count('cat'), '4 found')
    assert.strictEqual(count('cat', [4, 7]), '2 of 4')
    // Selected from its end.
    assert.strictEqual(count('cat', [18, 15]), '4 of 4')
    assert.strictEqual(count('cat', [0, 3], { caseSensitive: true, wholeWord: true }), '1 of 2')
    assert.strictEqual(count('c.t$', [0, 0], { regexp: true }), '2 found')
    assert.strictEqual(count('(', [0, 0], { regexp: true }), 'Not valid')
  })
  it('stops at a thousand', () => {
    const state = (length: number, at = 0) =>
      EditorState.create({ doc: 'x'.repeat(length), selection: { anchor: at, head: at + 1 } })
    const x = new SearchQuery({ search: 'x' })
    assert.strictEqual(countOf(state(1_000), x), '1 of 1,000')
    assert.strictEqual(countOf(state(1_001), x), '1 of 1,000+')
    assert.strictEqual(countOf(state(2_000, 1_500), x), '1,000+ found')
  })
})
