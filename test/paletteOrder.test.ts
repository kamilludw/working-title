import { expect, it } from 'vitest'
import { paletteOrder } from '../src/renderer/paletteOrder.ts'

const row = (title: string) => ({ id: title, title })
const order = (query: string, late: ReadonlyArray<string>, commands: ReadonlyArray<string>) =>
  paletteOrder(
    { choices: [...commands, 'Pull the rates chat'].map(row), late: new Set(late), places: [row('pull-worktree')] },
    query,
    ({ title }) => title,
  ).map(({ title }) => title)

it('a command that comes while ⌘K is open moves nothing, also when it fits better', () => {
  for (const query of ['pull', '']) {
    const before = order(query, [], ['Pull requests'])
    expect(order(query, ['Pull'], ['Pull', 'Pull requests'])).toEqual([...before, 'Pull'])
  }
  // The next letter puts the mark on the first one anyway.
  expect(order('pull', [], ['Pull', 'Pull requests'])[0]).toBe('Pull')
})

it('worktrees come after the rest, and only for a query', () => {
  expect(order('pull', [], ['Pull requests']).at(-1)).toBe('pull-worktree')
  expect(order(' ', [], ['Pull requests'])).toEqual(['Pull requests', 'Pull the rates chat'])
})
