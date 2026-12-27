import { expect, it } from 'vitest'
import { drawnText } from '../src/renderer/drawnText.ts'
import { markSpacedPaths } from '../src/renderer/spacedPaths.ts'

it.each([
  ['[a](/w/My work (2)/a.ts:3), then (b)', '[a](</w/My work (2)/a.ts:3>), then (b)'],
  ['![a](file:///w/My work/a.png) [b](~/My work/b)', '![a](<file:///w/My work/a.png>) [b](<~/My work/b>)'],
  ['[`a.ts`](docs/my notes.md#L3)', '[`a.ts`](<docs/my notes.md#L3>)'],
])('%s has addresses with spaces', (written, meant) => {
  expect(markSpacedPaths(written)).toBe(meant)
})

it.each([
  '[a](/w/a.ts "The title") [b](/w/b.ts (its title))',
  '[a](<//w/My work/a.ts>) and [b](/w/b.ts) with more',
  '[x] (see /a b) and f[0](some thing)',
  '`[a](/w/My work/a.ts)`',
  '```md\n[a](/w/My work/a.ts)\n```',
])('%s stays as it is', (written) => {
  expect(markSpacedPaths(written)).toBe(written)
})

it('are not among what the search finds', () => {
  expect(drawnText('See [the rates](/w/My work/a.ts).')).toBe('See the rates.')
})
