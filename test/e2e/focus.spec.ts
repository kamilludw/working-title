import { expect, type Hearthside, test } from './harness.ts'

const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const button = ({ page }: Hearthside, name: string) => page.getByRole('button', { name, exact: true })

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
