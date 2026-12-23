import { expect, test } from './harness.ts'

test('open panels, the palette and chats with the keyboard, and find them back after a restart', async ({
  hearthside,
}) => {
  const { page } = hearthside
  await hearthside.send('buy milk')
  await expect(hearthside.transcript()).toContainText('Echo: buy milk')
  await page.keyboard.press('Meta+n')
  await expect(page.getByRole('heading', { level: 1, name: 'New thread' })).toBeVisible()

  await page.keyboard.press('Meta+Shift+e')
  await expect(page.getByRole('complementary', { name: 'Files' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+e')
  await expect(page.getByRole('complementary')).toBeHidden()

  await page.keyboard.press('Meta+k')
  await page.keyboard.type('bmil')
  await expect(page.getByRole('dialog').getByRole('option', { selected: true })).toContainText('buy milk')
  await page.keyboard.press('Enter')
  const heading = page.getByRole('heading', { level: 1, name: 'buy milk' })
  await expect(heading).toBeVisible()

  // Also from Settings.
  await page.keyboard.press('Meta+,')
  await expect(heading).toBeHidden()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('bmil')
  await page.keyboard.press('Enter')
  await expect(heading).toBeVisible()

  await page.getByLabel('Message', { exact: true }).fill('half a thought')
  await page.keyboard.press('Meta+b')
  await expect(hearthside.sidebar()).toBeHidden()
  await hearthside.restart()
  await expect(hearthside.page.getByRole('heading', { level: 1, name: 'buy milk' })).toBeVisible()
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toHaveValue('half a thought')
  await expect(hearthside.sidebar()).toBeHidden()
})
