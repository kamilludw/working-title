import { describe, expect, it } from 'vitest'
import { blocksOf } from '../src/renderer/blocks.ts'
import { widenFences } from '../src/renderer/widenFences.ts'

const text = (...lines: ReadonlyArray<string>) => lines.join('\n')

describe('a block of Markdown with code in it', () => {
  it('is one block', () => {
    expect(
      widenFences(
        text(
          'Here:',
          '',
          '```markdown',
          '## Test',
          '',
          '```sh',
          'npm test',
          '```',
          '',
          '- [x] Run',
          '```',
          '',
          'Done.',
        ),
      ),
    ).toBe(
      text(
        'Here:',
        '',
        '````markdown',
        '## Test',
        '',
        '```sh',
        'npm test',
        '```',
        '',
        '- [x] Run',
        '````',
        '',
        'Done.',
      ),
    )
  })
  it('can have several in it, and be one of several', () => {
    const written = text('```md', '```sh', 'a', '```', 'or', '```diff', '-b', '```', '```')
    const wide = text('````md', '```sh', 'a', '```', 'or', '```diff', '-b', '```', '````')
    expect(widenFences(`${written}\n\n${written}`)).toBe(`${wide}\n\n${wide}`)
    expect(blocksOf(wide)).toEqual([wide])
  })
  it('is wider than all in it', () => {
    expect(widenFences(text('```md', '````ts', '```', '````', '```'))).toBe(
      text('`````md', '````ts', '```', '````', '`````'),
    )
  })
  it('can be in a list', () => {
    expect(widenFences(text('1. This', '   ```md', '   ```sh', '   a', '   ```', '   ```'))).toBe(
      text('1. This', '   ````md', '   ```sh', '   a', '   ```', '   ````'),
    )
  })
  it.each([
    ['is wide enough already', ['````md', '```sh', 'a', '```', '````']],
    ['has a separate one after it', ['```md', 'a', '```', '', '```sh', 'b', '```', '', '```', 'c', '```']],
    ['has one without a language, which can be its end', ['```md', '```', 'a', '```', '```']],
    ['has not ended yet', ['```md', '```sh', 'a', '```', 'b']],
    ['is only shown in another', ['````text', '```md', '```sh', 'a', '```', '```', '````']],
    ['is in tildes', ['~~~md', '```sh', 'a', '```', '~~~']],
    ['is not Markdown', ['```sh', '```ts', 'a', '```', '```']],
  ])('is left alone when it %s', (_, lines) => {
    expect(widenFences(text(...lines))).toBe(text(...lines))
  })
})
