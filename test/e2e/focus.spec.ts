import { expect, type Hearthside, test } from './harness.ts'

const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const button = ({ page }: Hearthside, name: string) => page.getByRole('button', { name, exact: true })
const openProject = (hearthside: Hearthside) =>
  hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()

test('delete chats one after another with the keyboard', async ({ hearthside }) => {
  const remove = (name: string) => button(hearthside, `Delete ${name}`)
  for (const name of ['one', 'two', 'three', 'four']) {
    if (name !== 'one') await hearthside.newThread()
    await hearthside.send(`/rename ${name}`)
    await hearthside.send('hello')
    await expect(hearthside.transcript()).toContainText('Echo: hello')
  }
  // Newest first, and the open one is `four`.
  await remove('three').press('Enter')
  await expect(remove('three')).toBeHidden()
  await expect(remove('two')).toBeFocused()
  await hearthside.page.keyboard.press('Enter')
  await expect(remove('one')).toBeFocused()
  await hearthside.page.keyboard.press('Enter')
  await expect(remove('one')).toBeHidden()
  await expect(remove('four')).toBeFocused()
  // The last one, while it isn't open.
  await openProject(hearthside)
  await remove('four').press('Enter')
  await expect(remove('four')).toBeHidden()
  await expect(button(hearthside, 'New chat in shop')).toBeFocused()
})

test('⇧Tab goes back to what asks something above the message box', async ({ hearthside }) => {
  const { page } = hearthside
  const plan = page.getByRole('switch', { name: 'Plan first' })
  await message(hearthside).press('Shift+Tab')
  await expect(plan).toBeChecked()
  await message(hearthside).press('Shift+Tab')
  await expect(plan).not.toBeChecked()
  await message(hearthside).press('Shift+Tab')
  await hearthside.send('add search')
  await expect(button(hearthside, 'Build it')).toBeVisible()
  await message(hearthside).press('Shift+Tab')
  await expect(button(hearthside, 'In a new chat')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(button(hearthside, 'Build it')).toBeFocused()
  await expect(plan).toBeChecked()

  await hearthside.newThread()
  await hearthside.send('limit 3600')
  await expect(page.getByRole('region', { name: 'Plan limit' })).toBeVisible()
  await message(hearthside).press('Shift+Tab')
  await expect(page.getByRole('region', { name: 'Plan limit' }).getByRole('button').last()).toBeFocused()
})

test('⌘, and ⌘B leave Settings as they are', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('navigation').getByRole('button', { name: 'Usage', exact: true }).click()
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('region', { name: 'Usage', exact: true })).toBeVisible()
  await page.keyboard.press('Meta+b')
  await page.getByRole('navigation').getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeVisible()
  await page.keyboard.press('Meta+b')
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeHidden()
})
