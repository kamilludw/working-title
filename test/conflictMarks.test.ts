import { assert, describe, it } from '@effect/vitest'
import { askToSolve } from '../src/renderer/conflicts.ts'
import { WHY_EACH_SIDE } from '../src/shared/asks.ts'
import { findConflicts, taking } from '../src/shared/conflictMarks.ts'

const take = (text: string, taken: Parameters<typeof taking>[2]) => {
  const [conflict] = findConflicts(text).conflicts
  assert(conflict)
  return text.slice(0, conflict.from) + taking(text, conflict, taken) + text.slice(conflict.to)
}

describe('the marks of a conflict', () => {
  const text = 'a\n<<<<<<< HEAD\nmine\n=======\ntheirs\nmore\n>>>>>>> origin/main\nb\n'
  it('separate the sides, of which any can be taken', () => {
    assert.strictEqual(take(text, 'current'), 'a\nmine\nb\n')
    assert.strictEqual(take(text, 'incoming'), 'a\ntheirs\nmore\nb\n')
    assert.strictEqual(take(text, 'both'), 'a\nmine\ntheirs\nmore\nb\n')
  })
  it('may have what was there before between them, and empty sides', () => {
    const before = '<<<<<<< HEAD\nmine\n||||||| 1234567\nold\n=======\n>>>>>>> 89 (Fix > it)'
    assert.strictEqual(take(before, 'both'), 'mine\n')
    assert.strictEqual(take(before, 'incoming'), '')
    assert.isNotNull(findConflicts(before).conflicts[0]?.marks.base)
  })
  it('keep the line endings of a file with several kinds', () =>
    assert.strictEqual(take('<<<<<<< a\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\nz\n', 'current'), 'x\r\nz\n'))
  it('are only complete ones, and the rest is still told', () => {
    const count = (text: string) => {
      const { conflicts, loose } = findConflicts(text)
      return [conflicts.length, loose]
    }
    assert.deepStrictEqual(count(text + text), [2, 0])
    assert.deepStrictEqual(count('Title\n=======\n<<<<<<<< x\nif (a <<<<<<< b)\n'), [0, 0])
    assert.deepStrictEqual(count('<<<<<<< a\nx\n'), [0, 1])
    assert.deepStrictEqual(count('x\n>>>>>>> b\n'), [0, 1])
    assert.deepStrictEqual(count(`<<<<<<< a\nx\n${text}`), [1, 1])
  })
})

describe('asking an agent to solve conflicts', () => {
  it('names the branches as they are in a rebase, and files as it sees them', () => {
    const request = askToSolve(
      {
        ...{ kind: 'rebase', current: 'origin/main', incoming: 'feature', step: { at: 1, of: 2 } },
        commit: { name: '1234567', subject: 'Add a basket' },
      },
      ['app/a.ts', 'b.ts'],
      'app/',
    )
    for (const part of [
      'Rebasing feature onto origin/main, at “Add a basket” (1234567)',
      '- a.ts\n- ../b.ts\n',
      'HEAD is origin/main and the other side is feature',
      'Don’t continue or abort the rebase',
      WHY_EACH_SIDE,
    ])
      assert.include(request, part)
  })
  it('has it read why each side changed a file, but not after a stash, which has no commits to read', () => {
    const request = (kind: 'merge' | 'apply') =>
      askToSolve({ kind, current: 'main', incoming: 'feature', step: null, commit: null }, ['a.ts'], '')
    assert.include(request('merge'), '`git log --merge --left-right -p -- <file>`')
    assert.notInclude(request('apply'), 'git log')
    assert.include(request('apply'), 'keep what both meant')
  })
})
