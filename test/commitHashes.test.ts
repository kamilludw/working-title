import { assert, describe, it } from '@effect/vitest'
import { linkCommits } from '../src/renderer/linkCommits.ts'
import { hashesIn } from '../src/shared/commitHash.ts'
import { Commit } from '../src/shared/rpc/git.ts'

const commit = Commit.make('3f2a91c'.padEnd(40, '0'))
const found = [{ commit, at: 0, subject: 'Keep empty rows' }]
const text = (value: string) => ({ type: 'text', value })

describe('hashes of commits', () => {
  it('are found in text and backticks, each once', () => {
    assert.deepStrictEqual(hashesIn('Fixed in 3f2a91c, (`abcdef0`) and 3f2a91c. Then 12e4567.'), [
      '3f2a91c',
      'abcdef0',
      '12e4567',
    ])
    assert.deepStrictEqual(hashesIn(`**${commit}**`), [commit])
  })
  it('are not dates, words, or a part of something longer', () => {
    for (const other of [
      '20261230',
      'defaced',
      '3f2a91',
      '3F2A91C',
      `${commit}0`,
      'src/3f2a91c.ts',
      '3f2a91c.ts',
      '3f2a91c/src',
      'x3f2a91c',
      '#3f2a91c',
      '3f2a91c^',
      'https://a.example/?at=3f2a91c',
      '3f2a91c4-12ab-4c3d-8e9f-0a1b2c3d4e5f',
      '--all',
    ])
      assert.deepStrictEqual(hashesIn(other), [], other)
  })
  it('take no longer in a huge word', () => {
    const start = performance.now()
    hashesIn('1a'.repeat(500_000))
    hashesIn('a'.repeat(1_000_000))
    hashesIn(' 1234567'.repeat(100_000))
    assert.isBelow(performance.now() - start, 1_000)
  })
  it('become links to the commits that are there, but not among other code or in links', () => {
    const kept = [
      { type: 'inlineCode', value: 'git show 3f2a91c' },
      { type: 'link', url: 'https://a.example', children: [text('3f2a91c')] },
      text(', '),
      text('abcdef0'),
    ]
    const block = { type: 'code', value: '3f2a91c' }
    const code = { type: 'inlineCode', value: '3f2a91c' }
    const tree = {
      type: 'root',
      children: [{ type: 'paragraph', children: [text('In 3f2a91c.'), code, ...kept] }, block],
    }
    linkCommits(found)(tree)
    const link = (child: object) => ({
      type: 'link',
      url: '',
      data: { hProperties: { dataCommit: commit } },
      children: [child],
    })
    assert.deepStrictEqual(tree.children as unknown, [
      { type: 'paragraph', children: [text('In '), link(text('3f2a91c')), text('.'), link(code), ...kept] },
      block,
    ])
  })
})
