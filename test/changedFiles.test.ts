import { describe, expect, it } from 'vitest'
import { editable, spotIn } from '../src/renderer/changedFiles.ts'
import { type ChangedFile, Commit, type Comparison } from '../src/shared/rpc/git.ts'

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
})
