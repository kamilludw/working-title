import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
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

test('open a folder that was dropped on the app', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  const title = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  const open = (path: string) =>
    app.evaluate(({ app }, path) => void app.emit('open-file', { preventDefault: () => {} }, path), path)
  await open(hearthside.project)
  await expect(title('shop')).toBeVisible()

  const other = join(home, 'code/other')
  mkdirSync(other)
  const asked = () => app.evaluate(() => (globalThis as { asked?: string }).asked)
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (_: unknown, { detail }: { detail: string }) => {
      Object.assign(globalThis, { asked: detail })
      return { response: 1, checkboxChecked: false }
    }) as unknown as typeof dialog.showMessageBox
  })
  await open(other)
  await expect.poll(asked).toContain(other)
  await expect(hearthside.sidebar()).not.toContainText('other')
  await hearthside.answer(0)
  await page.keyboard.press('Meta+,')
  await open(other)
  await expect(title('other')).toBeVisible()
  await expect(hearthside.sidebar()).toContainText('other')
})

test('a panel that fills the window makes way for what is opened', async ({ hearthside }) => {
  const { page } = hearthside
  const chat = page.getByLabel('Message', { exact: true })
  const fill = page.getByRole('button', { name: 'Fill the window' })
  await hearthside.panel('Files')
  await fill.click()
  await expect(chat).toBeHidden()
  await hearthside.sidebar().getByText('New thread', { exact: true }).click()
  await expect(chat).toBeVisible()
  await fill.click()
  await expect(chat).toBeHidden()
  await page.keyboard.press('Meta+n')
  await expect(chat).toBeVisible()
})
