import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

const row = (hearthside: Hearthside, title: string) =>
  hearthside.sidebar().getByRole('button', { name: new RegExp(`^(Claude|Codex) ${title}`) })
const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true })

/** Playwright always says that the page has the focus. */
const leaveWindow = (page: Page) =>
  page.evaluate(() => {
    document.hasFocus = () => false
    window.dispatchEvent(new Event('blur'))
  })

interface Shared {
  readonly notifications: ReadonlyArray<Electron.Notification>
  readonly tray: Electron.Tray
  readonly trayMenu: Electron.Menu
}
const notifications = ({ app }: Hearthside) =>
  app.evaluate(() =>
    (globalThis as unknown as Shared).notifications.map(({ actions, body, silent, title }) => ({
      title,
      body,
      silent,
      actions: actions.map(({ text }) => text),
    })),
  )
const badge = ({ app }: Hearthside) => app.evaluate(({ app }) => app.dock?.getBadge())
/** Opens the menu of the icon in the menu bar, and picks something from it. */
const trayMenu = ({ app }: Hearthside, pick: string | null = null) =>
  app.evaluate((_, pick) => {
    const shared = globalThis as unknown as Shared
    shared.tray.emit('right-click')
    const { items } = shared.trayMenu
    items.find(({ label }) => label === pick)?.click()
    return items.map(({ label, type }) => (type === 'separator' ? '-' : label))
  }, pick)
/** The right-click menu is the system's own, so choose from it in the main process. */
const choose = async (hearthside: Hearthside, title: string, label: string) => {
  await hearthside.app.evaluate(({ Menu }, label) => {
    Menu.prototype.popup = function (options) {
      Object.assign(globalThis, { offered: this.items.map((item) => item.label) })
      this.items.find((item) => item.label === label)?.click()
      options?.callback?.()
    }
  }, label)
  await row(hearthside, title).click({ button: 'right' })
  return hearthside.app.evaluate(() => (globalThis as unknown as { offered: ReadonlyArray<string> }).offered)
}

test('keep the Mac awake while a chat works', async ({ hearthside }) => {
  const { app, page } = hearthside
  const { pid } = app.process()
  const isHeld = () =>
    execFileSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' })
      .split('\n')
      .some((line) => line.includes(`pid ${pid}(`) && line.includes('NoIdleSleepAssertion'))
  /** As if the power changed. */
  const plug = (isIn: boolean, charge = 100) =>
    app.evaluate(
      ({ powerMonitor }, [isIn, charge]) => {
        Object.assign(globalThis, { charge })
        powerMonitor.isOnBatteryPower = () => !isIn
        powerMonitor.emit(isIn ? 'on-ac' : 'on-battery')
      },
      [isIn, charge] as const,
    )
  await plug(true)
  expect(isHeld()).toBe(false)
  await hearthside.send('wait')
  await expect(hearthside.sidebar()).toContainText('Working')
  await expect.poll(isHeld).toBe(true)
  await plug(false)
  await page.waitForTimeout(500)
  expect(isHeld()).toBe(true)
  await plug(true)
  await plug(false, 20)
  await expect.poll(isHeld).toBe(false)
  await plug(true)
  await expect.poll(isHeld).toBe(true)

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'General' }).click()
  const choice = page.getByRole('switch', { name: 'Stay awake while a chat works' })
  await expect(choice).toBeChecked()
  await choice.click()
  await expect.poll(isHeld).toBe(false)
  await choice.click()
  await expect.poll(isHeld).toBe(true)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(hearthside.sidebar()).not.toContainText('Working')
  await expect.poll(isHeld).toBe(false)

  // What goes by itself soon counts too, until the user takes it back.
  await hearthside.send('limit 3600')
  await page.getByRole('button', { name: /^Continue at/ }).click()
  await expect.poll(isHeld).toBe(true)
  await plug(false)
  await expect.poll(isHeld).toBe(false)
  await plug(true)
  await expect.poll(isHeld).toBe(true)
  await page.getByRole('button', { name: 'Delete queued' }).click()
  await expect.poll(isHeld).toBe(false)
})

test('hear that chats stop when the Mac sleeps', async ({ hearthside }) => {
  const { app, page } = hearthside
  // A minute that is over at once.
  await app.evaluate(({ powerMonitor }) => {
    const real = globalThis.setTimeout
    globalThis.setTimeout = ((run: () => void, ms: number) => real(run, ms === 60_000 ? 50 : ms)) as typeof setTimeout
    Object.assign(globalThis, { charge: 20 })
    powerMonitor.isOnBatteryPower = () => true
    powerMonitor.emit('on-battery')
  })
  await hearthside.send('wait')
  await expect
    .poll(() => notifications(hearthside))
    .toEqual([{ title: 'Battery at 20%', body: '1 chat stops when the Mac sleeps.', silent: true, actions: [] }])
  await app.evaluate(() => (globalThis as unknown as Shared).notifications[0]?.emit('click'))
  await expect(page.getByRole('main').getByRole('region', { name: 'Working' })).toBeVisible()
  await app.evaluate(({ powerMonitor }) => {
    powerMonitor.isOnBatteryPower = () => false
    powerMonitor.emit('on-ac')
  })
  await expect.poll(() => notifications(hearthside)).toEqual([])
})

test('hear about chats out of sight, and answer from outside the window', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('approve this')
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await hearthside.newThread()
  await hearthside.send('hold one')
  await expect(hearthside.sidebar()).toContainText('Working')
  await expect.poll(() => badge(hearthside)).toBe('1')
  // Both were in front of the user.
  expect(await notifications(hearthside)).toEqual([])
  expect((await trayMenu(hearthside)).slice(0, 6)).toEqual([
    'Needs you',
    'shop · approve this',
    'Working',
    'shop · hold one',
    '-',
    'Open',
  ])
  await leaveWindow(page)
  hearthside.goOn()
  await expect
    .poll(() => notifications(hearthside))
    .toEqual([{ title: 'shop · hold one', body: 'Done at last.', silent: true, actions: [] }])
  await expect(row(hearthside, 'hold one')).toContainText('Unread')

  // Opening it is reading it.
  await page.evaluate(() => {
    document.hasFocus = () => true
  })
  await row(hearthside, 'approve this').click()
  await expect(row(hearthside, 'hold one')).toContainText('Unread')
  await app.evaluate(() => (globalThis as unknown as Shared).notifications[0]?.emit('click'))
  await expect(heading(page, 'hold one')).toBeVisible()
  await expect(row(hearthside, 'hold one')).not.toContainText('Unread')
  await expect.poll(() => notifications(hearthside)).toEqual([])

  // Settings hide the chat too, and give way to it.
  await hearthside.send('approve that')
  await row(hearthside, 'approve this').click()
  await page.getByRole('button', { name: 'Allow once' }).click()
  await expect(hearthside.transcript()).toContainText('You chose accept')
  await hearthside.send('approve more')
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await trayMenu(hearthside, 'shop · hold one')
  await expect(heading(page, 'hold one')).toBeVisible()
  await page.getByRole('button', { name: 'Decline' }).click()
  await expect.poll(() => badge(hearthside)).toBe('1')
  await hearthside.send('wait')
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await leaveWindow(page)
  await hearthside.send('approve last')
  await expect
    .poll(() => notifications(hearthside))
    .toEqual([
      {
        title: 'shop · hold one',
        body: 'Run this command?\nmake test\nNeeds network access',
        silent: true,
        actions: ['Allow once', 'Decline'],
      },
    ])
  await expect.poll(() => badge(hearthside)).toBe('2')
  await app.evaluate(
    () => void (globalThis as unknown as Shared).notifications[0]?.emit('action', { actionIndex: 1 } as never),
  )
  await expect(hearthside.transcript()).toContainText('You chose decline')
  await expect.poll(() => badge(hearthside)).toBe('1')
  await expect
    .poll(() => notifications(hearthside))
    .toEqual([{ title: 'shop · hold one', body: 'You chose decline', silent: true, actions: [] }])
})

test('hear of no question that the overview shows', async ({ hearthside }) => {
  const { page } = hearthside
  const overview = page.getByRole('main')
  const asked = overview.getByRole('region', { name: 'Needs you' }).getByRole('listitem')
  /** One that asks once it may go on. */
  const ask = async (count: number) => {
    await hearthside.newThread()
    await hearthside.send('hold')
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
    await hearthside.send(`approve ${count}`)
    await page.keyboard.press('Meta+Shift+d')
    await expect(overview.getByRole('region', { name: 'Working' })).toBeVisible()
  }
  await ask(1)
  hearthside.goOn()
  await expect(asked).toHaveCount(1)
  await page.waitForTimeout(500)
  expect(await notifications(hearthside)).toEqual([])

  // With something over it, it can't be seen.
  await ask(2)
  await page.keyboard.press('Meta+k')
  await expect(page.getByRole('dialog')).toBeVisible()
  hearthside.goOn()
  await expect.poll(async () => (await notifications(hearthside)).length).toBe(1)
  await page.keyboard.press('Escape')
  await ask(3)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible()
  hearthside.goOn()
  await expect.poll(async () => (await notifications(hearthside)).length).toBe(2)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await ask(4)
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(900, 400))
  await overview.locator('[data-open]').last().focus()
  await expect
    .poll(() =>
      overview
        .locator('.overflow-y-auto')
        .first()
        .evaluate((it) => it.scrollTop),
    )
    .toBeGreaterThan(0)
  hearthside.goOn()
  await expect.poll(async () => (await notifications(hearthside)).length).toBe(3)
})

test('hear of a question when the page has crashed', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await hearthside.send('approve this')
  await page.keyboard.press('Meta+Shift+d')
  await expect(page.getByRole('main').getByRole('region', { name: 'Working' })).toBeVisible()
  expect(await notifications(hearthside)).toEqual([])
  // The app hears of the crash later than the call returns.
  await app.evaluate(async ({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    if (!window) throw new Error('No window')
    // One that is seen comes back by itself.
    window.hide()
    const contents = window.webContents
    const gone = new Promise((resolve) => contents.once('render-process-gone', resolve))
    contents.forcefullyCrashRenderer()
    await gone
  })
  hearthside.goOn()
  await expect.poll(async () => (await notifications(hearthside)).length).toBe(1)
})

test('hear of the open chat too when nobody is at the Mac', async ({ hearthside }) => {
  const { app, page } = hearthside
  /** As if the last touch was that long ago, in seconds. Null for somebody who is there. */
  const leave = (ago: number | null) =>
    app.evaluate(({ powerMonitor }, ago) => {
      powerMonitor.getSystemIdleState = () => (ago === null ? 'active' : 'idle')
      powerMonitor.getSystemIdleTime = () => ago ?? 0
    }, ago)
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(hearthside.sidebar()).not.toContainText('Working')
  await expect(hearthside.sidebar()).not.toContainText('Unread')
  await leave(120)
  await expect.poll(async () => (await notifications(hearthside)).map(({ body }) => body)).toEqual(['Echo: hello'])
  await expect(row(hearthside, 'hello')).toContainText('Unread')
  await leave(null)
  await expect(row(hearthside, 'hello')).not.toContainText('Unread')
  await expect.poll(() => notifications(hearthside)).toEqual([])
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
})

test('reply to a chat in its notification, with the window closed', async ({ hearthside }) => {
  const { app, page } = hearthside
  const reply = (text: string, state: 'active' | 'locked' = 'active') =>
    app.evaluate(
      ({ powerMonitor }, [text, state]) => {
        powerMonitor.getSystemIdleState = () => state as 'active'
        const [notification] = (globalThis as unknown as Shared).notifications
        notification?.emit('reply', { reply: text } as never)
        return notification?.hasReply
      },
      [text, state],
    )
  const bodies = async () => (await notifications(hearthside)).map(({ body }) => body)
  await hearthside.send('hold on')
  await expect(hearthside.sidebar()).toContainText('Working')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  await leaveWindow(page)
  hearthside.goOn()
  await expect.poll(bodies).toEqual(['Done at last.'])
  expect(await reply('not mine', 'locked')).toBe(true)
  await reply('  ')
  await reply('yes, and delete the branch\n')
  await expect.poll(bodies).toEqual(['Echo: yes, and delete the branch'])
  await expect(hearthside.transcript()).not.toContainText('not mine')
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false)
})

test('choose what to hear about', async ({ hearthside }) => {
  const switches = () => hearthside.page.getByRole('region', { name: 'Notifications' }).getByRole('switch')
  const open = async () => {
    await hearthside.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await hearthside.page.getByRole('button', { name: 'General', exact: true }).click()
  }
  const states = () => switches().evaluateAll((all) => all.map((input) => (input as HTMLInputElement).checked))
  await open()
  await expect.poll(states).toEqual([true, true, false])
  await switches().and(hearthside.page.getByLabel('Finished')).click()
  await expect.poll(states).toEqual([false, true, false])
  await switches().and(hearthside.page.getByLabel('Sound')).click()
  await expect.poll(states).toEqual([false, true, true])
  await hearthside.restart()
  await open()
  await expect.poll(states).toEqual([false, true, true])
  await hearthside.page.getByRole('button', { name: 'Back' }).click()
  await leaveWindow(hearthside.page)
  await hearthside.send('hello')
  await expect(row(hearthside, 'hello')).toContainText('Unread')
  await hearthside.send('approve this')
  await expect.poll(() => notifications(hearthside)).toMatchObject([{ silent: false, title: 'shop · hello' }])
})

test('see in the settings that macOS refuses notifications', async ({ hearthside }) => {
  const { app, page } = hearthside
  const refused = page.getByText('macOS didn’t show the last one.')
  const last = (event: string) =>
    app.evaluate((_, event) => {
      const { notifications } = globalThis as unknown as Shared
      notifications.at(-1)?.emit(event as 'show')
    }, event)
  await hearthside.send('hello')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'General', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('switch')).toHaveCount(3)
  await expect(refused).toBeHidden()
  await page.getByRole('button', { name: 'Back' }).click()
  await leaveWindow(page)
  await hearthside.send('again')
  await expect.poll(async () => (await notifications(hearthside)).length).toBeGreaterThan(0)
  await last('failed')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'General', exact: true }).click()
  await expect(refused).toBeVisible()
  await last('show')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(refused).toBeHidden()
})

test('pin and archive chats, and go through them with the keyboard', async ({ hearthside }) => {
  const { page } = hearthside
  const titles = () =>
    hearthside
      .sidebar()
      .getByRole('listitem')
      .filter({ has: page.getByRole('img') })
      .locator('[data-text]')
      .allTextContents()
  await hearthside.send('one')
  for (const title of ['two', 'three']) {
    await hearthside.newThread()
    await hearthside.send(title)
    await expect(row(hearthside, title)).toBeVisible()
  }
  await expect.poll(titles).toEqual(['three', 'two', 'one'])
  const width = async () => (await hearthside.sidebar().boundingBox())?.width
  const before = await width()
  await hearthside.sidebar().getByRole('button', { name: 'Pin one' }).click()
  await expect.poll(titles).toEqual(['one', 'three', 'two'])
  await expect(hearthside.sidebar().getByRole('button', { name: 'Unpin one' })).toBeVisible()
  expect(await width()).toBe(before)

  await page.keyboard.press('Meta+1')
  await expect(heading(page, 'one')).toBeVisible()
  await page.keyboard.press('Meta+Alt+ArrowUp')
  await expect(heading(page, 'two')).toBeVisible()
  await page.keyboard.press('Meta+Alt+ArrowDown')
  await expect(heading(page, 'one')).toBeVisible()

  await hearthside.send('wait here')
  await expect(hearthside.sidebar()).toContainText('Working')
  expect(await choose(hearthside, 'one', 'Archive')).toEqual(['Rename', 'Unpin', 'Follow Up…', 'Archive', 'Export…'])
  await expect(heading(page, 'three')).toBeVisible()
  await expect.poll(titles).toEqual(['three', 'two'])
  await expect(hearthside.sidebar()).not.toContainText('Working')
  const archive = hearthside.sidebar().getByRole('button', { name: 'Archived (1)' })
  await archive.click()
  await row(hearthside, 'one').click()
  await expect(page.getByRole('main').getByText('Archived')).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Echo: one')

  await hearthside.restart()
  await expect(hearthside.sidebar().getByRole('button', { name: 'Archived (1)' })).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  await expect(heading(hearthside.page, 'one')).toBeVisible()
  await hearthside.send('come back')
  await expect(hearthside.transcript()).toContainText('come back')
  await expect(hearthside.sidebar().getByRole('button', { name: 'Archived (1)' })).toBeHidden()
  await expect(hearthside.sidebar().getByRole('button', { name: 'Unpin one' })).toBeVisible()

  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('archive this')
  await hearthside.page.keyboard.press('Enter')
  await expect(hearthside.sidebar().getByRole('button', { name: 'Archived (1)' })).toBeVisible()
  expect(await choose(hearthside, 'one', 'Bring Back')).toEqual([
    'Rename',
    'Bring Back',
    'Follow Up…',
    'Fork with Another Model…',
    'Export…',
  ])
  await expect(hearthside.sidebar().getByRole('button', { name: 'Archived (1)' })).toBeHidden()
})

test('go to the chat that has waited longest', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('approve first')
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await hearthside.newThread()
  await hearthside.send('hold second')
  await expect(row(hearthside, 'hold second')).toBeVisible()
  await hearthside.newThread()
  hearthside.goOn()
  await expect(row(hearthside, 'hold second')).toContainText('Unread')
  // Neither list may cover the chat, or the other list.
  await page.keyboard.press('Meta+k')
  await page.keyboard.press('Meta+Shift+k')
  await expect(page.getByRole('dialog')).toHaveCount(1)
  await page.keyboard.press('Meta+Shift+a')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(heading(page, 'approve first')).toBeVisible()
  await page.getByRole('button', { name: 'Allow once' }).click()
  await expect(hearthside.transcript()).toContainText('You chose accept')
  await page.keyboard.press('Meta+Shift+a')
  await expect(heading(page, 'hold second')).toBeVisible()
  await expect(hearthside.sidebar()).not.toContainText('Unread')
})

test('keep the open chat marked as unread over a restart', async ({ hearthside }) => {
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('as unread')
  // Not offered before the turn has ended, a moment after its last word.
  await expect(hearthside.page.getByRole('option', { name: 'Mark this chat as unread' })).toBeVisible()
  await hearthside.page.keyboard.press('Enter')
  await expect(row(hearthside, 'one')).toContainText('Unread')
  await hearthside.restart()
  const { page } = hearthside
  await expect(hearthside.transcript()).toContainText('Echo: one')
  // Long enough for the window to have told what it shows.
  await page.waitForTimeout(1_000)
  await expect(row(hearthside, 'one')).toContainText('Unread')
  await page.keyboard.press('Meta+Shift+d')
  await expect(page.locator('[data-open]')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(heading(page, 'one')).toBeVisible()
  await expect(row(hearthside, 'one')).not.toContainText('Unread')
})

test('mark a chat as unread, to come back to it', async ({ hearthside }) => {
  const { page } = hearthside
  for (const title of ['one', 'two']) {
    if (title !== 'one') await hearthside.newThread()
    await hearthside.send(title)
    await expect(hearthside.transcript()).toContainText(`Echo: ${title}`)
    await expect(row(hearthside, title)).not.toContainText('Working')
  }
  const label = 'Mark as Unread'
  expect(await choose(hearthside, 'one', label)).toEqual([
    'Rename',
    'Pin',
    label,
    'Follow Up…',
    'Fork with Another Model…',
    'Archive',
    'Export…',
  ])
  await expect(row(hearthside, 'one')).toContainText('Unread')
  // The open one too, until the user has gone elsewhere in the app.
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('as unread')
  await page.keyboard.press('Enter')
  await expect(row(hearthside, 'two')).toContainText('Unread')
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
  })
  await page.keyboard.press('Meta+Shift+a')
  await expect(heading(page, 'one')).toBeVisible()
  await expect(row(hearthside, 'one')).not.toContainText('Unread')
  await expect(row(hearthside, 'two')).toContainText('Unread')
  await page.keyboard.press('Meta+Shift+a')
  await expect(heading(page, 'two')).toBeVisible()
  await expect(hearthside.sidebar()).not.toContainText('Unread')

  await page.keyboard.press('Meta+Shift+d')
  const inOverview = page.locator('[data-open]').filter({ hasText: 'two' })
  await expect(inOverview).toBeFocused()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Mark “two”')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Unread' }).getByRole('listitem')).toHaveCount(1)
  // It is already.
  await inOverview.click({ button: 'right' })
  await expect
    .poll(() => hearthside.app.evaluate(() => (globalThis as unknown as { offered: unknown }).offered))
    .toEqual(['Pin', 'Follow Up…', 'Fork with Another Model…', 'Archive', 'Export…'])
  expect(await notifications(hearthside)).toEqual([])
})

test('filter many chats, and search in all of them', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send(`About ADPLAT-1234\n${'line\n'.repeat(200)}`)
  await expect(hearthside.transcript()).toContainText('Echo: About')
  for (let nth = 0; nth < 3; nth++) {
    await hearthside.send(`message ${nth}\n${'more\n'.repeat(60)}`)
    await expect(hearthside.transcript()).toContainText(`Echo: message ${nth}`)
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  }
  const filter = page.getByLabel('Filter chats')
  await expect(filter).toBeHidden()
  for (let count = 2; count <= 16; count++) {
    await page.getByRole('button', { name: 'New chat in' }).click()
    await expect(row(hearthside, 'New chat')).toHaveCount(count - 1)
    // One without a draft would be used again.
    await page.getByLabel('Message', { exact: true }).fill('later')
  }
  await hearthside.send('the last one, with a longer name')
  await expect(row(hearthside, 'the last one')).toBeVisible()
  const width = async () => (await hearthside.sidebar().boundingBox())?.width
  const before = await width()
  await filter.fill('adplat')
  await expect(row(hearthside, 'New chat')).toHaveCount(0)
  await expect(row(hearthside, 'About ADPLAT-1234')).toBeVisible()
  expect(await width()).toBe(before)
  await filter.fill('nothing like it')
  await expect(hearthside.sidebar()).toContainText('Nothing found.')
  await filter.press('Escape')
  await expect(filter).toHaveValue('')
  await expect(row(hearthside, 'New chat')).toHaveCount(14)

  await page.keyboard.press('Meta+Shift+k')
  const search = page.getByRole('dialog', { name: 'Search all chats' })
  await expect(search).toContainText('Type at least three letters.')
  await page.keyboard.type('plat-12')
  await expect(search.getByRole('option')).toHaveCount(1)
  await expect(search.getByRole('option')).toContainText('About ADPLAT-1234 line')
  await expect(search.getByRole('option')).toContainText('shop')
  await expect(search.getByRole('option')).toContainText('+1 ·')
  await page.keyboard.press('Enter')
  await expect(heading(page, 'About ADPLAT-1234')).toBeVisible()
  await expect(hearthside.transcript().getByText('Echo: About ADPLAT-1234')).toBeInViewport()

  // Enter waits for what was typed last, not for what is still listed.
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('plat-12')
  await expect(search.getByRole('option')).toHaveCount(1)
  await search.getByRole('combobox').fill('longer name')
  await page.keyboard.press('Enter')
  await expect(heading(page, 'the last one, with a longer name')).toBeVisible()
  await expect(search).toBeHidden()
})

test('open what a search found at its words, and go on from there', async ({ hearthside }) => {
  const { page } = hearthside
  const lines = 'line\n\n'.repeat(100)
  await hearthside.send(`Birds\n\n${lines}here an ostrich\n\n${lines}and an \u00f3strich`)
  await expect(hearthside.transcript()).toContainText('Echo: Birds')
  for (let nth = 0; nth < 2; nth++) {
    await hearthside.send(`message ${nth}\n\n${lines}`)
    await expect(hearthside.transcript()).toContainText(`Echo: message ${nth}`)
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  }
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('here line ostrich')
  const found = page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option')
  await expect(found).toHaveCount(1)
  await expect(found.locator('mark', { hasText: 'ostrich' })).toBeVisible()
  await page.keyboard.press('Enter')
  const reply = hearthside.transcript().locator('[data-item]').filter({ hasText: 'Echo: Birds' })
  const marked = () => page.evaluate(() => [...(CSS.highlights.get('find-now') ?? [])].map(String))
  await expect(reply.getByText('here an ostrich')).toBeInViewport()
  expect(await marked()).toEqual(['ostrich'])
  await expect(page.getByRole('search')).toBeHidden()
  await expect.poll(marked).toEqual([])
  await expect(reply.getByText('here an ostrich')).toBeInViewport()

  await page.keyboard.press('Meta+f')
  const find = page.getByRole('textbox', { name: 'Find in chat' })
  await expect(find).toHaveValue('ostrich')
  await expect(page.getByRole('search')).toContainText('3 of 4')
  expect(await marked()).toEqual(['ostrich'])
  await find.press('Shift+Enter')
  await expect(page.getByRole('search')).toContainText('4 of 4')
  expect(await marked()).toEqual(['\u00f3strich'])
  await find.press('Escape')
  await page.keyboard.press('Meta+f')
  await expect(find).toHaveValue('')
})

test('a step that a search opened is still open when you come back to the chat', async ({ hearthside }) => {
  const { page } = hearthside
  const output = hearthside.transcript().getByText('the hidden needle')
  await hearthside.send('work')
  await expect(hearthside.transcript()).toContainText('make test')
  await page.keyboard.press('Meta+f')
  await page.getByRole('textbox', { name: 'Find in chat' }).fill('hidden needle')
  await expect(output).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(output).toBeVisible()
  await hearthside.newThread()
  await hearthside.sidebar().getByRole('button', { name: /work/ }).first().click()
  await expect(hearthside.transcript()).toContainText('make test')
  await expect(output).toBeVisible()
})

test('a plan that you opened is still open when you come back to the chat', async ({ hearthside }) => {
  const { page } = hearthside
  const last = page.getByText('Run the tests')
  await hearthside.send('work')
  await page.getByText('2 of 3:').click()
  await expect(last).toBeVisible()
  await hearthside.newThread()
  await expect(last).toHaveCount(0)
  await hearthside.sidebar().getByRole('button', { name: /work/ }).first().click()
  await expect(last).toBeVisible()
  await page.getByText('2 of 3:').click()
  await expect(last).toBeHidden()
})

test('what a search opened stays put when the chat gets another match before it', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send(`work please\n\n${'line\n\n'.repeat(100)}`)
  await expect(log.getByText('make test')).toBeVisible()
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('src price')
  await expect(page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  const marked = () => page.evaluate(() => CSS.highlights.get('find-now')?.size ?? 0)
  await expect.poll(marked).toBe(1)
  await expect.poll(marked).toBe(0)
  // The plan, which has the word too, comes back into the transcript.
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(log.getByText('2 of 3:')).toHaveCount(1)
  expect(await marked()).toBe(0)
  await page.keyboard.press('Meta+f')
  await expect(page.getByRole('search')).toContainText('3 of 4')
})

test('a search says that older chats are still being added, and lists them once they are', async ({ hearthside }) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  // It never gets to the end.
  db.exec(`INSERT INTO settings (key, value) VALUES ('search-unfilled', 'true');
    CREATE TRIGGER never_filled BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'not yet'); END`)
  await hearthside.launch()
  const { page } = hearthside
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('ostrich')
  const search = page.getByRole('dialog', { name: 'Search all chats' })
  await expect(search).toContainText('Older chats are still being added.')
  await expect(search.getByRole('option')).toHaveCount(0)
  const json = JSON.stringify({ id: 'old', status: 'completed', content: { _tag: 'UserMessage', text: 'an ostrich' } })
  db.prepare("INSERT INTO items (threadId, id, json) SELECT id, 'old', ? FROM threads").run(json)
  db.close()
  await expect(search.getByRole('option')).toHaveCount(1)
})

test('the shortcut for the next chat that waits lands on what it asks', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const approval = page.getByRole('region', { name: 'Run this command?' })
  await hearthside.send('approve this')
  // It came while the user was there to type.
  await expect(approval).toBeVisible()
  await expect(message).toBeFocused()
  await page.keyboard.press('Meta+Shift+a')
  await expect(approval).toBeFocused()
  await hearthside.newThread()
  await hearthside.send('ask that')
  const questions = page.getByRole('form', { name: 'Questions' })
  await expect(questions).toBeVisible()

  await page.keyboard.press('Meta+Shift+a')
  await expect(approval).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await expect(hearthside.transcript()).not.toContainText('You chose')
  await page.keyboard.press('Meta+Shift+a')
  await expect(questions).toBeFocused()
  // Any other way in is for typing.
  await row(hearthside, 'approve this').click()
  await expect(heading(page, 'approve this')).toBeVisible()
  await expect(message).toBeFocused()

  await page.keyboard.press('Meta+Shift+a')
  await expect(questions).toBeFocused()
  await page.keyboard.press('Meta+Shift+a')
  await expect(approval).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(approval.getByRole('button', { name: 'Allow once' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('You chose accept')
  await expect(message).toBeFocused()

  // Out from behind a terminal that fills the window.
  await row(hearthside, 'ask that').click()
  await hearthside.panel('Terminal')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await expect(questions).toBeHidden()
  await page.keyboard.press('Meta+Shift+a')
  await expect(questions).toBeFocused()
  const ways = [
    () => trayMenu(hearthside, 'shop · ask that'),
    async () => {
      await page.keyboard.press('Meta+Shift+k')
      await page.keyboard.type('ask that')
      await expect(page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option').first()).toBeVisible()
      await page.keyboard.press('Enter')
    },
  ]
  for (const way of ways) {
    // Also when it is not the open chat.
    for (const from of ['ask that', 'approve this']) {
      await page.getByRole('button', { name: 'Fill the window' }).click()
      await expect(questions).toBeHidden()
      await row(hearthside, from).click()
      if (from === 'ask that') await page.getByRole('button', { name: 'Fill the window' }).click()
      await way()
      await expect(questions).toBeVisible()
    }
  }
})

test('the menu bar shows a flame while agents work, and says the rest when pointed at', async ({ hearthside }) => {
  const { app, page } = hearthside
  const pictures = ['trayIcon', 'trayIconDot', 'trayIconWork', 'trayIconWorkDot'].map((name) => ({
    name,
    png: readFileSync(join(import.meta.dirname, `../../src/main/${name}.png`)).toString('base64'),
  }))
  const shown = () =>
    app.evaluate(({ nativeImage }, pictures) => {
      const { trayImage, trayTip } = globalThis as unknown as { trayImage: Electron.NativeImage; trayTip: string }
      const same = pictures.find(({ png }) => {
        const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'), { scaleFactor: 2 })
        return image.toBitmap({ scaleFactor: 2 }).equals(trayImage.toBitmap({ scaleFactor: 2 }))
      })
      return [same?.name, trayTip]
    }, pictures)
  await expect.poll(shown).toEqual(['trayIcon', 'Hearthside'])
  await hearthside.send('hold')
  await expect.poll(shown).toEqual(['trayIconWork', '1 working'])
  await hearthside.newThread()
  await hearthside.send('ask aside')
  await expect.poll(shown).toEqual(['trayIconWorkDot', '1 needs you · 1 working'])
  hearthside.goOn()
  // It works itself, and counts once.
  await expect.poll(shown).toEqual(['trayIconWorkDot', '1 needs you'])
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect.poll(shown).toEqual(['trayIconDot', '1 needs you'])
  await hearthside.newThread()
  await hearthside.send('timer 60')
  await expect.poll(shown).toEqual(['trayIconDot', '1 needs you'])
  await row(hearthside, 'ask aside').click()
  await page.getByRole('button', { name: 'Skip' }).click()
  await expect.poll(async () => (await shown())[0]).toBe('trayIcon')
  expect((await shown())[1]).toMatch(/^Goes on at \d\d:\d\d$/)
})

test('the menu bar says how many more chats there are, and leads to them', async ({ hearthside }) => {
  for (let count = 1; count <= 10; count++) {
    if (count > 1) await hearthside.newThread()
    await hearthside.send(`approve ${count}`)
    await expect(heading(hearthside.page, `approve ${count}`)).toBeVisible()
    await expect.poll(() => badge(hearthside)).toBe(String(count))
    if (count === 8) expect((await trayMenu(hearthside)).slice(8, 11)).toEqual(['shop · approve 8', '-', 'Open'])
  }
  expect((await trayMenu(hearthside)).slice(8, 12)).toEqual(['shop · approve 8', '2 more…', '-', 'Open'])
  await hearthside.page.getByRole('button', { name: 'Settings', exact: true }).click()
  await trayMenu(hearthside, '2 more…')
  await expect(heading(hearthside.page, 'Overview')).toBeVisible()
})

test('hear in another app that the background process stopped', async ({ hearthside }) => {
  const { app, page } = hearthside
  /** Its window has the focus or not, which it never has in a test. */
  const focus = (has: boolean) =>
    app.evaluate(({ BrowserWindow }, has) => {
      const [window] = BrowserWindow.getAllWindows()
      if (!window) throw new Error('no window')
      window.isFocused = () => has
      if (has) window.emit('focus')
    }, has)
  const kill = async () => {
    const pid = await app.evaluate(
      ({ app }) => app.getAppMetrics().find(({ name }) => name === 'Hearthside backend')?.pid,
    )
    if (pid === undefined) throw new Error('no backend')
    process.kill(pid, 'SIGKILL')
    await expect(page.getByRole('button', { name: 'Restart' })).toBeVisible()
  }
  await hearthside.send('approve this')
  await expect.poll(() => badge(hearthside)).toBe('1')
  await focus(false)
  await kill()
  const told = {
    title: 'Hearthside stopped working',
    body: 'Its background process ended, and agents and terminals with it.',
    silent: true,
    actions: [],
  }
  await expect.poll(() => notifications(hearthside)).toEqual([told])
  expect(await badge(hearthside)).toBe('')
  // Whoever opens the window sees it there.
  await focus(true)
  expect(await notifications(hearthside)).toEqual([])
  await page.getByRole('button', { name: 'Restart' }).click()
  await expect(hearthside.sidebar()).toContainText('approve this')

  await kill()
  await page.waitForTimeout(300)
  expect(await notifications(hearthside)).toEqual([])
})
