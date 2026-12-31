import { describe, expect, it } from 'vitest'
import {
  countComments,
  countIn,
  editable,
  type ListedGroup,
  listWith,
  matching,
  needsFilter,
  nextFile,
  nextTo,
  pathsOf,
  spotIn,
  sumsOf,
} from '../src/renderer/changedFiles.ts'
import { inOrder } from '../src/shared/generated.ts'
import { type ChangedFile, Commit, type Comparison, diffSizeOf, totalOf } from '../src/shared/rpc/git.ts'

const file = (path: string, value: Partial<ChangedFile> = {}): ChangedFile => ({
  ...{ path, from: null, status: 'modified', submodule: false, lines: { added: 1, removed: 0 } },
  ...value,
})
const group = (comparison: Comparison, ...files: ReadonlyArray<ChangedFile>) => ({ comparison, files, unlisted: 0 })
const commit = Commit.make('a'.repeat(40))
const [staged, unstaged] = [{ _tag: 'Staged' }, { _tag: 'Unstaged' }] as const

describe('a changed file in the editor', () => {
  it('has its path from the folder of the chat', () => {
    expect(editable(unstaged, file('apps/shop/src/a.ts'), 'apps/shop/')).toBe('src/a.ts')
    expect(editable({ _tag: 'SinceBase', commit }, file('a.ts'), '')).toBe('a.ts')
  })
  it('is not offered when it is gone, elsewhere, or as it was in a commit', () => {
    expect(editable(unstaged, file('README.md'), 'apps/shop/')).toBeNull()
    expect(editable(unstaged, file('a.ts', { status: 'deleted' }), '')).toBeNull()
    expect(editable(unstaged, file('lib', { submodule: true }), '')).toBeNull()
    expect(editable({ _tag: 'InCommit', commit, parent: null }, file('a.ts'), '')).toBeNull()
  })
})

describe('how much there is to read', () => {
  it('has a file once that is staged and changed again, with the lines of both', () => {
    const lines = { added: 2, removed: 1 }
    const both = [
      group(staged, file('a.ts', { lines }), file('b.png', { lines: null })),
      { ...group(unstaged, file('a.ts', { lines })), unlisted: 4 },
    ]
    expect(diffSizeOf(both)).toEqual({ files: 6, lines: 6 })
  })
})

describe('how much changed', () => {
  const lines = { added: 2, removed: 1 }
  const created = (count: number) =>
    Array.from({ length: count }, (_, n) => file(`new/${n}.ts`, { status: 'untracked', lines: null }))
  it('adds up the lines of all files', () => {
    expect(totalOf([])).toEqual({ files: 0, lines: null })
    const both = [group(staged, file('a.ts', { lines })), group(unstaged, file('b.ts', { lines }))]
    expect(totalOf(both)).toEqual({ files: 2, lines: { added: 4, removed: 2 } })
  })
  it('says nothing of lines that nobody counted', () => {
    const image = file('a.png', { lines: null })
    expect(totalOf([group(unstaged, image)])).toEqual({ files: 1, lines: null })
    expect(totalOf([group(unstaged, image, file('b.ts', { lines }))])).toEqual({ files: 2, lines })
  })
  it('never gives the lines of some files for those of all', () => {
    const counted = file('a.ts', { lines })
    expect(totalOf([group(unstaged, counted, ...created(300))])).toEqual({ files: 301, lines })
    expect(totalOf([group(unstaged, counted, ...created(301))])).toEqual({ files: 302, lines: null })
    expect(totalOf([{ ...group(unstaged, counted), unlisted: 5 }])).toEqual({ files: 6, lines: null })
  })
  it('nor in the heading of a list, also with a filter', () => {
    const counted = file('a.ts', { lines })
    const linesOf = (group: ListedGroup) => sumsOf(group).own.lines
    expect(linesOf(group(unstaged, counted, ...created(300)))).toEqual(lines)
    expect(linesOf(group(unstaged, counted, ...created(301)))).toBeNull()
    const found = (count: number) =>
      matching([group(unstaged, counted, file('a.txt', { status: 'untracked', lines: null }), ...created(count))], 'a.')
    expect(found(299).map(linesOf)).toEqual([lines])
    expect(found(300).map(linesOf)).toEqual([null])
  })
})

describe('a filter on the changed files', () => {
  const many = Array.from({ length: 15 }, (_, n) => file(`many/${n}.ts`))
  const moved = file('src/cart.ts', { from: 'old/basket.ts', status: 'renamed' })
  it('is for more than 15, in all groups together', () => {
    expect(needsFilter([group(unstaged, ...many)])).toBe(false)
    expect(needsFilter([group(staged, moved), group(unstaged, ...many)])).toBe(true)
    expect(needsFilter([{ ...group(unstaged), unlisted: 16 }])).toBe(true)
  })
  it('finds any part of a path, also of where a file was, and keeps how many there are', () => {
    const groups = [group(staged, moved), group(unstaged, ...many)]
    const found = (filter: string) =>
      matching(groups, filter).map((it) => [it.files.map(({ path }) => path), sumsOf(it).own.total])
    expect(found(' MANY/1.')).toEqual([
      [[], 1],
      [['many/1.ts'], 15],
    ])
    expect(found('Basket')[0]).toEqual([['src/cart.ts'], 1])
    expect(matching(groups, ' ')).toBe(groups)
  })
  it('keeps conflicts in every list', () => {
    const [found] = matching([group(unstaged, file('both.ts', { status: 'conflicted' }), ...many)], 'nowhere')
    expect(found?.files.map(({ path }) => path)).toEqual(['both.ts'])
  })
  it('does nothing with few files', () => {
    const groups = [group(staged, moved)]
    expect(matching(groups, 'zzz')).toBe(groups)
  })
  it('stages both names of a file that was moved', () => {
    expect(pathsOf([moved, file('a.ts')])).toEqual(['old/basket.ts', 'src/cart.ts', 'a.ts'])
  })
})

describe('the place in a list of files', () => {
  const groups = [group(staged, file('a.ts'), file('z.ts')), group(unstaged, file('b.ts'), file('d.ts'))]
  it('stays at its file', () => {
    expect(spotIn(groups, null)).toBeNull()
    expect(spotIn(groups, { key: 'Unstaged d.ts', offset: 40 })).toEqual({ key: 'Unstaged d.ts', offset: 40 })
  })
  it('goes to the next one of the group when that is gone, or to the top', () => {
    expect(spotIn(groups, { key: 'Unstaged c.ts', offset: 40 })).toEqual({ key: 'Unstaged d.ts', offset: 0 })
    expect(spotIn(groups, { key: 'Unstaged e.ts', offset: 40 })).toBeNull()
    expect(spotIn([], { key: 'Unstaged b.ts', offset: 40 })).toBeNull()
  })
  it('is for the keyboard the next one of the group, or its last, or the first of all', () => {
    const keys = ['Staged a.ts', 'Staged z.ts', 'Unstaged b.ts', 'Unstaged d.ts']
    expect(nextTo(keys, 'Unstaged c.ts')).toBe('Unstaged d.ts')
    expect(nextTo(keys, 'Unstaged e.ts')).toBe('Unstaged d.ts')
    expect(nextTo(keys.slice(0, 2), 'Unstaged b.ts')).toBe('Staged a.ts')
    expect(nextTo([], 'Unstaged b.ts')).toBeNull()
  })
})

describe('lockfiles and generated files', () => {
  const lines = { added: 100, removed: 50 }
  const lock = file('pnpm-lock.yaml', { lines })
  const snapshot = file('src/__snapshots__/a.snap', { lines })
  const files = [file('credentials.ts'), file('go.sum', { status: 'conflicted' }), lock, snapshot, file('z.ts')]
  const list = group(unstaged, ...inOrder(files))
  const names = (files: ReadonlyArray<ChangedFile>) => files.map(({ path }) => path)

  it('come last, but not one with conflicts', () => {
    expect(names(list.files)).toEqual(['credentials.ts', 'go.sum', 'z.ts', 'pnpm-lock.yaml', snapshot.path])
  })
  it('have a sum of their own, also with a filter', () => {
    const { generated, own } = sumsOf(list)
    expect([own.total, own.lines]).toEqual([3, { added: 3, removed: 0 }])
    expect([generated?.total, generated?.lines]).toEqual([2, { added: 200, removed: 100 }])
    const many = Array.from({ length: 15 }, (_, n) => file(`many/${n}.ts`))
    const [found] = matching([group(unstaged, ...inOrder([...files, ...many]))], '.yaml')
    const filtered = found && sumsOf(found)
    expect([filtered?.own.files.length, filtered?.own.total]).toEqual([1, 18])
    expect([names(filtered?.generated?.files ?? []), filtered?.generated?.total]).toEqual([['pnpm-lock.yaml'], 2])
  })
  it('are no list apart when nothing else changed, and have what is not listed', () => {
    expect(sumsOf(group(unstaged, lock, snapshot))).toMatchObject({ own: { total: 2 }, generated: null })
    expect(sumsOf({ ...list, unlisted: 4 })).toMatchObject({ own: { total: 3 }, generated: { total: 6, lines: null } })
    expect(sumsOf({ ...group(unstaged, file('a.ts')), unlisted: 4 }).own.total).toBe(5)
  })
  it('leave your place and the keyboard at the file below, in this order', () => {
    // The keyboard stays among files without conflicts: those have a list of their own.
    const keys = names(list.files)
      .filter((path) => path !== 'go.sum')
      .map((path) => `Unstaged ${path}`)
    const after = (gone: string) => {
      const next = spotIn([list], { key: `Unstaged ${gone}`, offset: 3 })?.key.slice(9)
      return [next, nextTo(keys, `Unstaged ${gone}`)?.slice(9)]
    }
    expect(after('src/a.ts')).toEqual(['z.ts', 'z.ts'])
    // The last that somebody wrote.
    expect(after('zz.ts')).toEqual(['pnpm-lock.yaml', 'pnpm-lock.yaml'])
    expect(after('a.lock')).toEqual(['pnpm-lock.yaml', 'pnpm-lock.yaml'])
    expect(after('src/__snapshots__/b.snap')).toEqual([undefined, snapshot.path])
  })
})

describe('review comments', () => {
  const inHead = { _tag: 'InCommit', commit, parent: null } as const
  it('are shown in the first list that has their file', () => {
    const lists = [
      { scope: 'uncommitted', groups: [group(staged, file('a.ts')), group(unstaged, file('b.ts'))] },
      { scope: 'branch', groups: [group({ _tag: 'SinceBase', commit }, file('b.ts'), file('c.ts'))] },
    ] as const
    expect(listWith('b.ts', lists)).toEqual({ scope: 'uncommitted', key: 'Unstaged b.ts' })
    expect(listWith('c.ts', lists)).toEqual({ scope: 'branch', key: 'SinceBase c.ts' })
    expect(listWith('gone.ts', lists)).toBeNull()
  })
  it('open the changes they were made on, when the file is still among those', () => {
    const lists = [
      { scope: 'uncommitted', groups: [group(staged, file('a.ts')), group(unstaged, file('a.ts'))] },
      { scope: 'branch', groups: [group({ _tag: 'SinceBase', commit }, file('a.ts'))] },
    ] as const
    expect(listWith('a.ts', lists, 'Unstaged')).toEqual({ scope: 'uncommitted', key: 'Unstaged a.ts' })
    expect(listWith('a.ts', lists, 'SinceBase')).toEqual({ scope: 'branch', key: 'SinceBase a.ts' })
    expect(listWith('a.ts', lists, 'SinceMessage')).toEqual({ scope: 'uncommitted', key: 'Staged a.ts' })
  })
  it('are counted by file, the files as they are apart from those in a commit, once something is written', () => {
    const comment = { id: 'x', path: 'a.ts', line: 1, quote: 'a', text: 'Why?' }
    const counts = countComments([comment, comment, { ...comment, commit }, { ...comment, path: 'b.ts', text: ' ' }])
    expect(countIn(counts, unstaged, 'a.ts')).toBe(2)
    expect(countIn(counts, inHead, 'a.ts')).toBe(1)
    expect(countIn(counts, unstaged, 'b.ts')).toBe(0)
  })
})

it('goes to the next file with lines to see, through all groups, and not round', () => {
  const groups = [
    group(staged, file('a.ts'), file('b.png', { lines: null })),
    group(unstaged, file('lib', { submodule: true }), file('mode.sh', { lines: { added: 0, removed: 0 } })),
    group({ _tag: 'SinceBase', commit }, file('new.ts', { status: 'untracked', lines: null })),
  ]
  expect(nextFile(groups, 'Staged a.ts', 1)).toBe('SinceBase new.ts')
  expect(nextFile(groups, 'SinceBase new.ts', -1)).toBe('Staged a.ts')
  expect(nextFile(groups, 'SinceBase new.ts', 1)).toBeNull()
  expect(nextFile(groups, 'Staged gone.ts', 1)).toBeNull()
})
