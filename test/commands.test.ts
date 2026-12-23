import { assert, describe, it } from '@effect/vitest'
import { best, score } from '../src/renderer/fuzzy.ts'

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
