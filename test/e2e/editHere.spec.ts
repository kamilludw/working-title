import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './harness.ts'

test('an agent changes the lines of the cursor, and the user keeps or undoes that', async ({ hearthside }) => {
  const { page } = hearthside
  const before = 'const one = 1\nconst two = 2\nconst three = 3\n'
  hearthside.write('cart.ts', before)
  await hearthside.panel('Files')
  const panel = page.getByRole('complementary', { name: 'Files' })
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  await panel.getByRole('treeitem', { name: 'cart.ts', exact: true }).click()
  const editor = panel.locator('.cm-content')
  await editor.getByText('two').click()

  await page.keyboard.press('Meta+i')
  const wish = panel.getByLabel('What to change')
  await expect(wish).toBeFocused()
  await expect(panel.locator('.cm-here')).toHaveText('const two = 2')
  await page.keyboard.type('say who did it')
  await page.keyboard.press('Enter')
  await expect(editor).toContainText('// Written by')
  await expect(panel.locator('.cm-hereBefore')).toHaveText('const two = 2')
  await expect(editor).toContainText('const three = 3')
  await expect(wish).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(wish).toHaveCount(0)
  await expect(editor).not.toContainText('// Written by')
  await expect(editor).toBeFocused()

  // What can't be done says why, and changes nothing. It can be stopped.
  await page.keyboard.press('Meta+i')
  await page.keyboard.type('impossible')
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('alert')).toHaveText('There is nothing to do.')
  await wish.fill('wait for it')
  await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: 'Stop writing' }).click()
  await expect(wish).toBeEditable()

  await wish.fill('again')
  await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: 'Keep' }).click()
  await expect(panel.locator('.cm-hereBefore')).toHaveCount(0)
  await expect(editor).toContainText('// Written by')
  // Nothing is saved before the user does that.
  const read = () => readFileSync(join(hearthside.project, 'cart.ts'), 'utf8')
  expect(read()).toBe(before)
  await page.keyboard.press('Meta+s')
  await expect.poll(read).toMatch(/^const one = 1\n {2}\/\/ Written by .+\nconst three = 3\n$/)
})

test('what to change is kept when the user looks elsewhere, which stops the agent', async ({ hearthside }) => {
  const { page } = hearthside
  const before = 'const one = 1\nconst two = 2\n'
  hearthside.write('cart.ts', before)
  hearthside.write('price.ts', 'price\n')
  await hearthside.panel('Files')
  const panel = page.getByRole('complementary', { name: 'Files' })
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  const open = (name: string) => panel.getByRole('treeitem', { name, exact: true }).click()
  const editor = panel.locator('.cm-content')
  const wish = panel.getByLabel('What to change')
  const alert = page.getByRole('alert')
  const leaveAndReturn = async () => {
    await open('price.ts')
    await expect(editor).toHaveText('price')
    await expect(wish).toHaveCount(0)
    await open('cart.ts')
    await editor.getByText('two').click()
    await expect(wish).toHaveCount(0)
    await page.keyboard.press('Meta+i')
    await expect(wish).toBeFocused()
  }
  await open('cart.ts')
  await editor.getByText('two').click()
  await page.keyboard.press('Meta+i')
  await page.keyboard.type('say who')
  await leaveAndReturn()
  await expect(wish).toHaveValue('say who')
  await expect(alert).toHaveCount(0)
  // Typing replaces it, and Escape forgets it.
  await page.keyboard.type('wait for it')
  await expect(wish).toHaveValue('wait for it')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+i')
  await expect(wish).toHaveValue('')

  const told = 'Your last request for cart.ts was stopped: you left while the agent was writing.'
  await page.keyboard.type('wait for it')
  await page.keyboard.press('Enter')
  await expect(wish).not.toBeEditable()
  await leaveAndReturn()
  await expect(alert).toHaveText(told)
  await expect(wish).toHaveValue('wait for it')
  await expect(wish).toBeEditable()
  await expect(editor).toHaveText(before.replaceAll('\n', ''))
  await page.getByRole('button', { name: 'Dismiss' }).click()

  // Stopped by the user, there is nothing to tell.
  await wish.press('Enter')
  await panel.getByRole('button', { name: 'Stop writing' }).click()
  await expect(wish).toBeEditable()
  await leaveAndReturn()
  await expect(alert).toHaveCount(0)

  // What it wrote before that stays in the file.
  await wish.fill('again')
  await wish.press('Enter')
  await expect(editor).toContainText('// Written by')
  await wish.fill('wait for it')
  await wish.press('Enter')
  await expect(wish).not.toBeEditable()
  await open('price.ts')
  await expect(alert).toHaveText(told)
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await open('cart.ts')
  await editor.getByText('// Written by').click()
  await page.keyboard.press('Meta+i')
  await expect(wish).toHaveValue('wait for it')

  // Another chat in the same folder has the same file open.
  await panel.getByRole('button', { name: 'Show the chat too' }).click()
  await hearthside.send('hello')
  await wish.press('Enter')
  await expect(wish).not.toBeEditable()
  await hearthside.newThread()
  await expect(alert).toHaveText(told)
  await expect(wish).toHaveCount(0)
})
