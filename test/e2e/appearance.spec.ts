import { readFileSync } from 'node:fs'
import { expect, test } from './harness.ts'

test('choose a theme and a size, which stay, like the place of the window', async ({ hearthside }) => {
  const background = () => hearthside.page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  const zoom = () =>
    hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getZoomFactor())
  const bounds = () => hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds())
  const open = async () => {
    // Playwright makes every page light.
    await hearthside.page.emulateMedia({ colorScheme: null })
    await hearthside.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await hearthside.page.getByRole('button', { name: 'Appearance' }).click()
  }
  await open()
  const choose = (name: string) => hearthside.page.getByRole('radio', { name }).locator('..').click()
  await choose('Light')
  await expect.poll(background).toBe('rgb(255, 255, 255)')
  await choose('Dark')
  await expect.poll(background).toBe('rgb(27, 27, 29)')
  await choose('110%')
  await expect.poll(zoom).toBeCloseTo(1.1)
  const place = { x: 120, y: 90, width: 900, height: 640 }
  await hearthside.app.evaluate(({ BrowserWindow }, place) => BrowserWindow.getAllWindows()[0]?.setBounds(place), place)
  await expect.poll(() => JSON.parse(readFileSync(`${hearthside.home}/data/window.json`, 'utf8')).bounds).toEqual(place)

  await hearthside.restart()
  await open()
  await expect.poll(background).toBe('rgb(27, 27, 29)')
  await expect.poll(zoom).toBeCloseTo(1.1)
  expect(await bounds()).toEqual(place)
  // The menu works too, and Settings follows.
  await hearthside.app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find(({ label }) => label === 'View')
    view?.submenu?.items.find(({ label }) => label === 'Actual Size')?.click()
  })
  await expect(hearthside.page.getByRole('radio', { name: '100%' })).toBeChecked()
})
