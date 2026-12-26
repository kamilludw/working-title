import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './harness.ts'

test('open panels, the palette and chats with the keyboard, and find them back after a restart', async ({
  hearthside,
}) => {
  const { page } = hearthside
  await hearthside.send('buy milk')
  await expect(hearthside.transcript()).toContainText('Echo: buy milk')
  await page.keyboard.press('Meta+n')
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()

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
  await expect(title('New chat')).toBeVisible()
  await expect(hearthside.sidebar().getByRole('region', { name: 'other' })).toContainText('New chat')
})

test('open several folders while the app starts', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  const folders = ['one', 'two', 'three'].map((name) => join(home, 'code', name))
  for (const folder of folders) mkdirSync(folder)
  await app.evaluate(({ dialog }) => {
    const asked: Array<string> = []
    Object.assign(globalThis, { asked })
    dialog.showMessageBox = (async (_: unknown, { detail }: { detail: string }) => {
      asked.push(detail.split('\n')[0] ?? '')
      return { response: 0, checkboxChecked: false }
    }) as unknown as typeof dialog.showMessageBox
  })
  const asked = () => app.evaluate(() => (globalThis as unknown as { asked: Array<string> }).asked)
  // The page only listens once it knows the projects.
  await hearthside.beforeAnswers(async () => {
    await page.reload()
    for (const folder of folders)
      await app.evaluate(({ app }, path) => void app.emit('open-file', { preventDefault: () => {} }, path), folder)
    await page.waitForTimeout(500)
    expect(await asked()).toEqual([])
  })
  await expect.poll(asked).toEqual(folders)
  for (const name of ['one', 'two', 'three'])
    await expect(hearthside.sidebar().getByRole('region', { name, exact: true })).toBeVisible()
})

test('a panel that fills the window makes way for what is opened', async ({ hearthside }) => {
  const { page } = hearthside
  const chat = page.getByLabel('Message', { exact: true })
  const fill = page.getByRole('button', { name: 'Fill the window' })
  await hearthside.panel('Files')
  await fill.click()
  await expect(chat).toBeHidden()
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await expect(chat).toBeVisible()
  await fill.click()
  await expect(chat).toBeHidden()
  await page.keyboard.press('Meta+n')
  await expect(chat).toBeVisible()
})

test('a message can still be typed when the storage is full', async ({ hearthside }) => {
  const { page } = hearthside
  await page.evaluate(() => {
    for (let size = 4_000_000; size >= 1; size = Math.floor(size / 2))
      try {
        for (let nth = 0; ; nth++) localStorage.setItem(`full-${size}-${nth}`, 'x'.repeat(size))
      } catch {}
  })
  const message = page.getByLabel('Message', { exact: true })
  await message.pressSequentially('hello there')
  await expect(message).toHaveValue('hello there')
})

test('shortcuts leave what is behind a dialog alone', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+k')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Meta+b')
  await page.keyboard.press('Meta+Shift+e')
  // Another dialog instead of this one is fine.
  await page.keyboard.press('Meta+Shift+k')
  await expect(page.getByRole('dialog', { name: 'Search all chats' })).toBeVisible()
  await expect(dialog).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(hearthside.sidebar()).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Files' })).toBeHidden()
  await page.keyboard.press('Meta+b')
  await expect(hearthside.sidebar()).toBeHidden()
})

test('a long path in an error stays in the window', async ({ hearthside }) => {
  const { app, page } = hearthside
  const folder = join(hearthside.home, 'code', 'a-name-without-a-space'.repeat(5))
  mkdirSync(folder)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, folder)
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar()).toContainText('a-name-without-a-space')
  rmSync(folder, { recursive: true })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 400))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(640)
  await hearthside.sidebar().getByRole('button', { name: 'Open the folder of a-name' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('is not there any more')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(640)
  await expect(alert.getByRole('button', { name: 'Dismiss' })).toBeInViewport({ ratio: 1 })
  await alert.getByRole('button', { name: 'Dismiss' }).click()
  await expect(alert).toBeHidden()
})
