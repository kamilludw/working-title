import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

const changes = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Changes' })
const lines = Array.from({ length: 40 }, (_, line) => `line ${line + 1}`)
const textWith = (changed: Readonly<Record<number, string>>) =>
  `${lines.map((line, index) => changed[index + 1] ?? line).join('\n')}\n`

test('stage, unstage and discard parts of a file', async ({ hearthside }) => {
  const { git, page, project } = hearthside
  const run = git.bind(hearthside)
  hearthside.write('src/cart.ts', textWith({}))
  run('add', '.')
  run('commit', '-qm', 'Cart')
  hearthside.write('src/cart.ts', textWith({ 3: 'three', 20: 'twenty\ntwenty and a half', 38: 'thirty-eight' }))
  const staged = () =>
    run('diff', '--cached', '-U0')
      .match(/^[+-][^+-].*$/gm)
      ?.join() ?? ''
  const onDisk = () => readFileSync(join(project, 'src/cart.ts'), 'utf8')

  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'cart.ts', exact: false }).first().click()
  const stage = panel.getByRole('button', { name: 'Stage this change', exact: true })
  const discard = panel.getByRole('button', { name: 'Discard this change' })
  await expect(stage).toHaveCount(3)
  await stage.first().click()
  await expect(stage).toHaveCount(2)
  expect(staged()).toBe('-line 3,+three')

  // Only one of the new lines, by its number and with the keyboard.
  const content = panel.locator('.cm-content')
  await panel.locator('.cm-line', { hasText: 'twenty and a half' }).click({ clickCount: 3 })
  await expect(panel.locator('.cm-tooltip').getByRole('button')).toHaveText(['Comment', 'Ask', 'Stage', 'Discard'])
  await page.keyboard.press('s')
  await expect.poll(staged).toBe('-line 3,+three,-line 20,+twenty and a half')
  await expect(content).toBeFocused()
  await expect(panel.locator('.cm-deletedChunk', { hasText: 'line 20' })).toBeHidden()

  // The next one of what is left, and back.
  await panel.locator('.cm-line', { hasText: 'thirty-eight' }).click()
  await page.keyboard.press('Backspace')
  await expect(discard).toHaveCount(1)
  expect(onDisk()).not.toContain('thirty-eight')
  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText('Discarded 1 line of cart.ts')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(discard).toHaveCount(2)
  await expect(undo).toBeHidden()
  expect(onDisk()).toContain('thirty-eight')

  // And out again.
  await panel.getByRole('button', { name: 'cart.ts', exact: false }).first().click()
  const unstage = panel.getByRole('button', { name: 'Unstage this change' })
  await expect(unstage).toHaveCount(2)
  await unstage.first().click()
  await expect.poll(staged).toBe('-line 20,+twenty and a half')
})

test('discards in a row come back together, and typing a comment takes nothing', async ({ hearthside }) => {
  const { git, page, project } = hearthside
  const run = git.bind(hearthside)
  hearthside.write('src/cart.ts', textWith({}))
  run('add', '.')
  run('commit', '-qm', 'Cart')
  const changed = textWith({ 3: 'three', 20: 'twenty', 38: 'thirty-eight' })
  hearthside.write('src/cart.ts', changed)
  const onDisk = () => readFileSync(join(project, 'src/cart.ts'), 'utf8')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'cart.ts', exact: false }).first().click()

  await panel.locator('.cm-line', { hasText: 'twenty' }).click({ clickCount: 3 })
  await page.keyboard.press('Enter')
  const comment = panel.getByLabel('Comment', { exact: true })
  await expect(comment).toBeFocused()
  await page.keyboard.type('sss')
  await page.keyboard.press('Backspace')
  await expect(comment).toHaveValue('ss')
  expect(run('diff', '--cached')).toBe('')
  expect(onDisk()).toBe(changed)

  const discard = panel.getByRole('button', { name: 'Discard this change' })
  await discard.first().click()
  await expect(discard).toHaveCount(2)
  await discard.last().click()
  await expect(discard).toHaveCount(1)
  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText('Discarded 2 lines of cart.ts')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(discard).toHaveCount(3)
  expect(onDisk()).toBe(changed)
})

test('a few changes in a long file are shown and staged one by one', async ({ hearthside }) => {
  const { git } = hearthside
  const run = git.bind(hearthside)
  const long = Array.from({ length: 2_500 }, (_, at) => `const value${at} = compute(${at}, 'some text')`)
  hearthside.write('src/long.ts', `${long.join('\n')}\n`)
  run('add', '.')
  run('commit', '-qm', 'Long')
  hearthside.write(
    'src/long.ts',
    `${long.map((line, at) => (at % 300 === 100 ? `${line} // now` : line)).join('\n')}\n`,
  )
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'long.ts', exact: false }).first().click()
  await expect(panel.locator('.cm-deletedLine').first()).toBeVisible()
  // Only what is near is drawn, so the changes after the first ones may not be.
  await expect(panel.locator('.cm-deletedChunk').first().locator('.cm-deletedLine')).toHaveCount(1)
  await panel.getByRole('button', { name: 'Stage this change', exact: true }).first().click()
  await expect.poll(() => run('diff', '--cached', '--numstat')).toMatch(/^1\t1\t/)
  expect(run('diff', '--numstat')).toMatch(/^7\t7\t/)
})

test('after the last change of a file, the keyboard goes on at the next file', async ({ hearthside }) => {
  const { git, page } = hearthside
  const run = git.bind(hearthside)
  const names = ['a.ts', 'b.ts', 'c.ts', 'd.ts']
  for (const name of names) hearthside.write(`src/${name}`, 'one\ntwo\n')
  run('add', '.')
  run('commit', '-qm', 'Four')
  for (const name of names) hearthside.write(`src/${name}`, 'one\nTWO\n')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  const row = (name: string) =>
    panel.locator(`[data-file="Unstaged src/${name}"]`).getByRole('button', { name, exact: false }).first()
  const content = (name: string) => panel.getByLabel(`Diff of src/${name}`)
  const take = async (name: string, key: string) => {
    await content(name).locator('.cm-line', { hasText: 'TWO' }).click()
    await page.keyboard.press(key)
    await expect(row(name)).toHaveCount(0)
  }

  await row('b.ts').click()
  await take('b.ts', 's')
  await expect(row('c.ts')).toBeFocused()
  await page.keyboard.press('Alt+F5')
  await expect(content('c.ts')).toBeFocused()
  await take('c.ts', 'Backspace')
  await expect(row('d.ts')).toBeFocused()
  // None is after the last one.
  await page.keyboard.press('Alt+F5')
  await take('d.ts', 's')
  await expect(row('a.ts')).toBeFocused()

  // Whoever is somewhere else by then stays there.
  await page.keyboard.press('Alt+F5')
  await content('a.ts').locator('.cm-line', { hasText: 'TWO' }).click()
  await page.keyboard.press('s')
  const message = panel.getByLabel('Commit message')
  await message.click()
  await expect(row('a.ts')).toHaveCount(0)
  await expect(message).toBeFocused()
})
