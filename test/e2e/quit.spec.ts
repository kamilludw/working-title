import { expect, type Hearthside, test } from './harness.ts'

type Shared = {
  tray: Electron.Tray
  trayMenu: Electron.Menu
  quits: ReadonlyArray<{ message: string; detail: string; onWindow: boolean }>
}
/** As ⌘Q does, with this answer to its question. */
const quit = ({ app }: Hearthside, answer: 'Quit When Done' | 'Cancel' | 'Quit Now') =>
  app.evaluate(({ app }, answer) => {
    Object.assign(globalThis, { quitAnswer: answer })
    setTimeout(() => app.quit())
  }, answer)
const asked = ({ app }: Hearthside) => app.evaluate(() => (globalThis as unknown as Shared).quits)
const menu = ({ app }: Hearthside) =>
  app.evaluate(() => {
    const shared = globalThis as unknown as Shared
    shared.tray.emit('right-click')
    return shared.trayMenu.items.map(({ label }) => label)
  })
const isVisible = ({ app }: Hearthside) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.isVisible()))

test('quit once a chat and what is queued in it are done', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await hearthside.send('after that')
  await expect(page.getByRole('list', { name: 'Queue' })).toContainText('after that')
  await quit(hearthside, 'Quit When Done')
  await expect.poll(() => isVisible(hearthside)).toBe(false)
  expect(await asked(hearthside)).toEqual([
    {
      message: '1 chat isn’t done yet',
      detail: 'shop · hold\n\nQuit When Done closes the window. Opening it again calls that off.',
      onWindow: true,
    },
  ])
  const items = await menu(hearthside)
  expect(items[0]).toBe('Quits when 1 chat is done')
  expect(items.at(-1)).toBe('Quit Now')

  const closed = app.waitForEvent('close')
  hearthside.goOn()
  await closed
  await hearthside.launch()
  await expect(hearthside.transcript()).toContainText('Echo: after that')
  await expect(hearthside.transcript()).not.toContainText('The app was quit')
})

test('a chat that asks keeps the app open, and opening the window calls the quit off', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('approve this')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  // Main knows that it asks.
  await expect.poll(() => app.evaluate(({ app }) => app.dock?.getBadge())).toBe('1')
  await quit(hearthside, 'Cancel')
  await expect.poll(async () => (await asked(hearthside)).length).toBe(1)
  expect(await isVisible(hearthside)).toBe(true)
  await quit(hearthside, 'Quit When Done')
  await expect.poll(() => isVisible(hearthside)).toBe(false)
  expect((await asked(hearthside))[1]?.detail).toMatch(/^shop · approve this \(needs you\)\n/)
  await app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(() => isVisible(hearthside)).toBe(true)
  const items = await menu(hearthside)
  expect(items.at(-1)).toBe('Quit')
  expect(items.join()).not.toContain('Quits when')
  // Done now, but the app stays.
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
  await page.waitForTimeout(500)
  expect(await isVisible(hearthside)).toBe(true)
})

for (const [message, reply] of [
  ['serve', 'pnpm dev'],
  ['timer 60', 'I look again later.'],
] as const)
  test(`quit without a question after “${message}”`, async ({ hearthside }) => {
    const { app, page } = hearthside
    await hearthside.send(message)
    await expect(page.getByRole('main')).toContainText(reply)
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    // The question would keep it open.
    const closed = app.waitForEvent('close')
    await quit(hearthside, 'Cancel')
    await closed
    await hearthside.launch()
  })
