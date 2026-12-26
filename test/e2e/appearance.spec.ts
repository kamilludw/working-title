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
  const view = (item: string) =>
    hearthside.app.evaluate(({ Menu }, item) => {
      const view = Menu.getApplicationMenu()?.items.find(({ label }) => label === 'View')
      view?.submenu?.items.find(({ label }) => label === item)?.click()
    }, item)
  await view('Actual Size')
  await expect(hearthside.page.getByRole('radio', { name: '100%' })).toBeChecked()
  for (const size of ['110%', '125%']) {
    await view('Zoom In')
    await expect(hearthside.page.getByRole('radio', { name: size })).toBeChecked()
  }
})

test('a panel leaves room for the window’s buttons when nothing else is on the left', async ({ hearthside }) => {
  const { app, page } = hearthside
  const resize = (width: number) =>
    app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 700), width)
  const header = page.getByRole('complementary', { name: 'Changes' }).locator('> header')
  await resize(1000)
  await hearthside.panel('Changes')
  await expect(header).toHaveCSS('padding-left', '20px')
  await page.keyboard.press('Meta+b')
  await expect(header).toHaveCSS('padding-left', '84px')
  // Then the chat is on the left.
  await resize(1300)
  await expect(header).toHaveCSS('padding-left', '20px')
})

test('in full screen, where macOS hides the window’s buttons, nothing leaves room for them', async ({ hearthside }) => {
  const { app, page } = hearthside
  const header = page.getByRole('main').locator('> header')
  await page.keyboard.press('Meta+b')
  await expect(header).toHaveCSS('padding-left', '84px')
  // Said, not done: macOS refuses it while the screen is locked.
  const fill = (on: boolean) =>
    app.evaluate(({ BrowserWindow }, on) => {
      const [window] = BrowserWindow.getAllWindows()
      if (!window) return
      window.isFullScreen = () => on
      window.emit(on ? 'enter-full-screen' : 'leave-full-screen')
    }, on)
  await fill(true)
  await expect(header).toHaveCSS('padding-left', '20px')
  await page.reload()
  await expect(header).toHaveCSS('padding-left', '20px')
  await fill(false)
  await expect(header).toHaveCSS('padding-left', '84px')
})

test('settings stay in place when a page of them gets a scroll bar', async ({ hearthside }) => {
  const { app, page } = hearthside
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  for (const width of [1100, 640]) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 760), width)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    const inside = async (section: string) => {
      await page.getByRole('button', { name: section, exact: true }).click()
      const scroller = page.getByRole('region', { name: section, exact: true }).locator('header + div')
      return scroller.evaluate((element) => {
        const { left, width } = (element.firstElementChild as HTMLElement).getBoundingClientRect()
        return { left, width, scrolls: element.scrollHeight > element.clientHeight }
      })
    }
    const [short, long] = [await inside('Notifications'), await inside('Shortcuts')]
    expect([short.scrolls, long.scrolls]).toEqual([false, true])
    expect(long.left).toBe(short.left)
    expect(long.width).toBe(short.width)
  }
})

test('no page of the settings is wider than a narrow window with large text', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(640, 760)
    BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1.25)
  })
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(512)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  for (const [section, shows] of [
    ['General', 'Quick ask'],
    ['Usage', 'Last 30 days, in this app'],
    ['Appearance', 'Size'],
  ] as const) {
    await page.getByRole('button', { name: section, exact: true }).click()
    const region = page.getByRole('region', { name: section, exact: true })
    await expect(region.getByText(shows, { exact: true }).last()).toBeVisible()
    const over = await region
      .locator('header + div')
      .evaluate((scroller) => scroller.scrollWidth - scroller.clientWidth)
    expect(over, section).toBe(0)
  }
})

test('the names in Usage can be read in any window', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Usage', exact: true }).click()
  for (const [width, zoom] of [
    [640, 1],
    [680, 1.1],
    [756, 1.25],
    [820, 1.25],
    [1100, 1],
  ] as const) {
    await app.evaluate(
      ({ BrowserWindow }, [width, zoom]) => {
        BrowserWindow.getAllWindows()[0]?.setSize(width, 760)
        BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(zoom)
      },
      [width, zoom] as const,
    )
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(Math.round(width / zoom))
    for (const name of ['Claude', 'shop']) {
      const cut = await page.getByRole('rowheader', { name }).evaluate((cell) => cell.scrollWidth - cell.clientWidth)
      expect.soft(cut, `${name} at ${width}, ${zoom}`).toBeLessThanOrEqual(0)
    }
  }
})

test('with large text in a narrow window, nothing of Changes, Shortcuts and plan limits is cut', async ({
  hearthside,
}) => {
  const { app, page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  hearthside.write('a.ts', 'x\n')
  await hearthside.panel('Changes')
  const show = page.getByRole('toolbar', { name: 'Show' })
  await expect(show.getByRole('button', { name: 'History' })).toBeVisible()
  const enlarge = async (zoom: number) => {
    await app.evaluate(({ BrowserWindow }, zoom) => {
      BrowserWindow.getAllWindows()[0]?.setSize(640, 760)
      BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(zoom)
    }, zoom)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(Math.round(640 / zoom))
  }
  const beyond = (parts: ReturnType<typeof page.locator>) =>
    parts.evaluateAll((all) => all.filter((it) => it.getBoundingClientRect().right > innerWidth).length)
  for (const zoom of [1.25, 1.5]) {
    await enlarge(zoom)
    expect.soft(await beyond(show.getByRole('button')), `Changes at ${zoom}`).toBe(0)
  }
  await page.keyboard.press('Meta+Comma')
  await page.getByRole('button', { name: 'Shortcuts', exact: true }).click()
  const names = page.getByRole('region', { name: 'Shortcuts', exact: true }).locator('[data-row] > span')
  await expect(names.first()).toBeVisible()
  const cut = () => names.evaluateAll((all) => all.filter((it) => it.scrollWidth > it.clientWidth).map(String))
  for (const zoom of [1.25, 1.5]) {
    await enlarge(zoom)
    expect.soft(await cut(), `Shortcuts at ${zoom}`).toEqual([])
  }
  await page.getByRole('button', { name: 'Anthropic' }).click()
  const limits = page.getByRole('list', { name: 'Usage of' })
  await expect(limits).toContainText('resets')
  for (const zoom of [1.25, 1.5]) {
    await enlarge(zoom)
    expect.soft(await beyond(limits.locator('span')), `Limits at ${zoom}`).toBe(0)
    for (const meter of await limits.getByRole('meter').all())
      expect.soft((await meter.boundingBox())?.width, `Meter at ${zoom}`).toBeGreaterThan(30)
  }
})
