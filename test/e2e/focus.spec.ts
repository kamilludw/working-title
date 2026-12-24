import { expect, test } from './harness.ts'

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
