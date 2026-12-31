import { readFileSync, writeFileSync } from 'node:fs'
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
    await hearthside.page.getByRole('button', { name: 'General', exact: true }).click()
  }
  await open()
  const choose = (name: string) => hearthside.page.getByRole('radio', { name }).locator('..').click()
  const view = (item: string) =>
    hearthside.app.evaluate(({ Menu }, item) => {
      const view = Menu.getApplicationMenu()?.items.find(({ label }) => label === 'View')
      view?.submenu?.items.find(({ label }) => label === item)?.click()
    }, item)
  await choose('Light')
  await expect.poll(background).toBe('rgb(255, 255, 255)')
  await view('Zoom In')
  await expect.poll(zoom).toBeCloseTo(1.1)
  await choose('Dark')
  await expect.poll(background).toBe('rgb(27, 27, 29)')
  expect(await zoom()).toBeCloseTo(1.1)
  const place = { x: 120, y: 90, width: 900, height: 640 }
  await hearthside.app.evaluate(({ BrowserWindow }, place) => BrowserWindow.getAllWindows()[0]?.setBounds(place), place)
  await expect.poll(() => JSON.parse(readFileSync(`${hearthside.home}/data/window.json`, 'utf8')).bounds).toEqual(place)

  await hearthside.restart()
  await open()
  await expect.poll(background).toBe('rgb(27, 27, 29)')
  await expect.poll(zoom).toBeCloseTo(1.1)
  expect(await bounds()).toEqual(place)
  await view('Actual Size')
  await expect.poll(zoom).toBe(1)
  for (const size of [1.1, 1.25]) {
    await view('Zoom In')
    await expect.poll(zoom).toBeCloseTo(size)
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

test('all of General is in sight in a new window', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'General', exact: true }).click()
  await expect(page.getByRole('switch', { name: 'Sound' })).toBeInViewport({ ratio: 1 })
  const scroller = page.getByRole('region', { name: 'General', exact: true }).locator('header + div')
  expect(await scroller.evaluate(({ clientHeight, scrollHeight }) => scrollHeight - clientHeight)).toBe(0)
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
    const [short, long] = [await inside('Permissions'), await inside('Shortcuts')]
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
    ['General', 'Notifications'],
    ['Usage', 'Last 30 days, in this app'],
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
    // Rounded up or down, as the display has it.
    await expect.poll(async () => Math.abs((await page.evaluate(() => innerWidth)) - width / zoom)).toBeLessThan(1)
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
    await expect.poll(async () => Math.abs((await page.evaluate(() => innerWidth)) - 640 / zoom)).toBeLessThan(1)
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
    for (const limit of await limits.getByRole('listitem').all()) {
      const meter = await limit.getByRole('meter').boundingBox()
      const percent = await limit.getByText(/^\d+%$/).boundingBox()
      if (!meter || !percent) throw new Error('A limit is not in sight.')
      expect.soft(meter.width, `Meter at ${zoom}`).toBeGreaterThan(30)
      expect.soft(percent.x, `Beside its meter at ${zoom}`).toBeGreaterThanOrEqual(meter.x + meter.width)
    }
    const cutNames = limits
      .locator('span')
      .evaluateAll((all) => all.filter((it) => it.scrollWidth > it.clientWidth).length)
    expect.soft(await cutNames, `Names of limits at ${zoom}`).toBe(0)
  }
})

test('a low window grows with the text, so that what waits for you stays in sight', async ({ hearthside }) => {
  const size = () => hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize())
  const allow = () => hearthside.transcript().getByRole('button', { name: 'Allow once' })
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 400))
  await expect.poll(size).toEqual([640, 400])
  await hearthside.send('approve this')
  await expect(allow()).toBeInViewport({ ratio: 1 })
  await hearthside.app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find(({ label }) => label === 'View')
    for (const _ of [1.1, 1.25, 1.5]) view?.submenu?.items.find(({ label }) => label === 'Zoom In')?.click()
  })
  await expect.poll(size).toEqual([640, 665])
  // Rounded up or down, as the display has it.
  await expect.poll(() => hearthside.page.evaluate(() => [426, 427].includes(innerWidth) && innerHeight)).toBe(443)
  // At the end, where the chat goes after it was drawn anew.
  const isInSight = () =>
    allow().evaluate((button) => {
      const scroller = button.closest('[role=log]')?.parentElement
      if (!scroller) return false
      const isAtEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1
      return isAtEnd && button.getBoundingClientRect().top >= scroller.getBoundingClientRect().top
    })
  await expect.poll(isInSight).toBe(true)

  // One that was left lower than that, by an older build.
  const file = `${hearthside.home}/data/window.json`
  const kept = () => JSON.parse(readFileSync(file, 'utf8'))
  await expect.poll(() => kept().bounds?.height).toBe(665)
  await hearthside.app.close()
  const left = kept()
  writeFileSync(file, JSON.stringify({ ...left, bounds: { ...left.bounds, height: 400 } }))
  await hearthside.launch()
  await expect.poll(size).toEqual([640, 665])
})

test('a low window grows after full screen, where the text became larger', async ({ hearthside }) => {
  const { app } = hearthside
  const size = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize())
  const isFull = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFullScreen())
  const fill = (on: boolean) =>
    app.evaluate(({ BrowserWindow }, on) => BrowserWindow.getAllWindows()[0]?.setFullScreen(on), on)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 400))
  await expect.poll(size).toEqual([640, 400])
  await fill(true)
  await expect.poll(isFull).toBe(true)
  await app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find(({ label }) => label === 'View')
    for (const _ of [1.1, 1.25, 1.5]) view?.submenu?.items.find(({ label }) => label === 'Zoom In')?.click()
  })
  await fill(false)
  await expect.poll(isFull).toBe(false)
  await expect.poll(size).toEqual([640, 665])
})
