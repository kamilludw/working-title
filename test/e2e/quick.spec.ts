import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

type Shared = { shortcuts: Record<string, () => void> }

const command = async ({ page }: Hearthside, name: string) => {
  await page.keyboard.press('Meta+k')
  await page.getByRole('combobox', { name: 'Commands and chats' }).fill(name)
  await page.getByRole('option', { name }).first().click()
}
const openSettings = async ({ page }: Hearthside, section: string) => {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: section }).click()
}
/** Presses the shortcut, as any app would. */
const press = ({ app }: Hearthside, keys: string) =>
  app.evaluate((_, keys) => (globalThis as unknown as Shared).shortcuts[keys]?.(), keys)
const registered = ({ app }: Hearthside) => app.evaluate(() => Object.keys((globalThis as unknown as Shared).shortcuts))
const quickPage = async ({ app }: Hearthside) => {
  await expect.poll(() => app.windows().filter((it) => it.url().endsWith('quick.html')).length).toBe(1)
  const found = app.windows().find((it) => it.url().endsWith('quick.html'))
  if (!found) throw new Error('no window')
  return found
}
const isQuickShown = ({ app }: Hearthside) =>
  app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some((it) => it.webContents.getURL().endsWith('quick.html') && it.isVisible()),
  )
const killBackend = ({ app }: Hearthside) =>
  app.evaluate(({ app }) => {
    const backend = app.getAppMetrics().find(({ name }) => name === 'Hearthside backend')
    if (backend) process.kill(backend.pid, 'SIGKILL')
  })

test('scratch chats belong to no project', async ({ hearthside }) => {
  const { page } = hearthside
  await expect(hearthside.sidebar()).not.toContainText('Scratch')
  await command(hearthside, 'New scratch chat')
  // Until then the box is that of the chat before.
  await expect(
    hearthside.sidebar().getByRole('region', { name: 'Scratch' }).locator('[aria-current=true]'),
  ).toBeVisible()
  await hearthside.send('what is a monad')
  await expect(hearthside.transcript()).toContainText('Echo: what is a monad')
  await expect(page.getByRole('button', { name: 'New chat from here' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Put the files back to how they were here' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Delete Scratch' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Rename Scratch' })).toHaveCount(0)

  // The panels work in its folder, which is no repository.
  await hearthside.panel('Changes')
  await expect(page.getByText('Not a git repository')).toBeVisible()
  await hearthside.panel('Changes')
  await hearthside.panel('Files')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await hearthside.panel('Files')
  await hearthside.panel('Terminal')
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)

  await hearthside.restart()
  await expect(hearthside.sidebar()).toContainText('Scratch')

  // Without a chat there is nothing to go to.
  const again = hearthside.page
  await again.getByRole('button', { name: 'Delete what is a monad' }).click()
  await expect(hearthside.sidebar()).not.toContainText('Scratch')
  await again.keyboard.press('Meta+k')
  await again.getByRole('combobox', { name: 'Commands and chats' }).fill('scratch')
  // The random folder of the test can hold these letters too.
  await expect(again.getByRole('option').first()).toHaveText('New scratch chat')
})

test('ask from any app', async ({ hearthside }) => {
  const { page } = hearthside
  expect(await registered(hearthside)).toEqual([])
  await openSettings(hearthside, 'General')
  const choices = page.getByRole('group', { name: 'Quick ask' })
  await choices.getByText('⌥Space', { exact: true }).click()
  await expect.poll(() => registered(hearthside)).toEqual(['Alt+Space'])
  await choices.getByText('⌥⇧Space', { exact: true }).click()
  await expect.poll(() => registered(hearthside)).toEqual(['Alt+Shift+Space'])
  await expect(page.getByRole('switch', { name: 'Open at login' })).toBeDisabled()

  await press(hearthside, 'Alt+Shift+Space')
  const quick = await quickPage(hearthside)
  const box = quick.getByLabel('Message')
  await box.fill('half a thought')
  await box.press('Escape')
  await expect.poll(() => isQuickShown(hearthside)).toBe(false)
  await press(hearthside, 'Alt+Shift+Space')
  await expect.poll(() => isQuickShown(hearthside)).toBe(true)
  await expect(box).toHaveValue('half a thought')

  // In the background.
  await quick.getByLabel('Project').selectOption('shop')
  await box.fill('first question')
  await box.press('Enter')
  await expect.poll(() => isQuickShown(hearthside)).toBe(false)
  await expect(page.getByRole('region', { name: 'General' })).toBeVisible()

  // And in the main window.
  await press(hearthside, 'Alt+Shift+Space')
  await expect(box).toHaveValue('')
  await expect(quick.getByLabel('Project').locator('option:checked')).toHaveText('shop')
  await quick.getByLabel('Project').selectOption('Scratch')
  await box.fill('second question')
  await box.press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('Echo: second question')
  await expect.poll(() => isQuickShown(hearthside)).toBe(false)
  await expect(hearthside.sidebar()).toContainText('first question')

  // The words that keep it going count here too.
  await press(hearthside, 'Alt+Shift+Space')
  const keepGoing = quick.getByRole('switch', { name: /^Keep going/ })
  await expect(keepGoing).toBeHidden()
  await box.fill('todo hello, keep going until 10')
  await expect(quick.getByRole('switch', { name: /^Keep going until (\w+ )?10:00$/ })).toBeChecked()
  await quick.screenshot({ path: test.info().outputPath('quick-keep-going.png') })
  await box.press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('Went on with what is left')
  await press(hearthside, 'Alt+Shift+Space')
  await box.fill('todo hello, bye, keep going')
  await keepGoing.click()
  await expect(keepGoing).not.toBeChecked()
  await box.press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(hearthside.transcript()).not.toContainText('Went on with what is left')

  // It has the same walls as the main window.
  expect(await quick.evaluate(() => typeof (globalThis as Record<string, unknown>).require)).toBe('undefined')

  await hearthside.restart()
  await expect.poll(() => registered(hearthside)).toEqual(['Alt+Shift+Space'])
})

test('ask about a pasted picture from any app', async ({ hearthside }) => {
  const { home, page } = hearthside
  await openSettings(hearthside, 'General')
  await page.getByRole('group', { name: 'Quick ask' }).getByText('⌥Space', { exact: true }).click()
  await expect.poll(() => registered(hearthside)).toEqual(['Alt+Space'])
  await page.getByRole('button', { name: 'Back' }).click()
  await press(hearthside, 'Alt+Space')
  const quick = await quickPage(hearthside)
  const box = quick.getByLabel('Message')
  const paste = (height: number, type = 'image/png') =>
    box.evaluate(
      async (element, { height, type }) => {
        const canvas = new OffscreenCanvas(400, height)
        const context = canvas.getContext('2d')
        if (!context) return
        context.fillStyle = 'teal'
        context.fillRect(0, 0, 400, height)
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'a.png', { type }))
        element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
      },
      { height, type },
    )
  const images = quick.getByRole('list', { name: 'Images' }).getByRole('listitem')
  const error = quick.getByRole('alert')
  const bin = images.getByRole('button', { name: 'Remove image' })

  // It is kept with the draft, and goes with the bin.
  await quick.getByLabel('Project').selectOption('shop')
  await box.fill('what is this')
  await paste(9_000)
  await expect(images).toHaveCount(5)
  await paste(9_000)
  await expect(images).toHaveCount(10)
  await quick.screenshot({ path: test.info().outputPath('quick-many.png') })
  await expect(quick.getByRole('button', { name: 'Ask ⏎' })).toBeInViewport({ ratio: 1 })
  for (let left = 9; left > 0; left--) {
    await bin.first().click()
    await expect(images).toHaveCount(left)
  }
  await expect(box).toBeFocused()
  await paste(100, 'image/tiff')
  await expect(error).toContainText('Only PNG, JPEG, GIF and WebP')
  await expect(images).toHaveCount(1)
  await quick.screenshot({ path: test.info().outputPath('quick-error.png') })
  await box.press('Escape')
  await expect.poll(() => isQuickShown(hearthside)).toBe(false)
  await press(hearthside, 'Alt+Space')
  await expect.poll(() => isQuickShown(hearthside)).toBe(true)
  await expect(images).toHaveCount(1)

  // One that can't be saved leaves no chat, and everything to be sent again.
  const folder = join(home, 'data/images')
  rmSync(folder, { recursive: true, force: true })
  writeFileSync(folder, '')
  await box.press('Enter')
  await expect(error).toContainText('could not be saved')
  await expect(box).toHaveValue('what is this')
  await expect(images).toHaveCount(1)
  await expect(hearthside.sidebar()).not.toContainText('what is this')
  await expect(hearthside.sidebar().getByText('New chat', { exact: true })).toHaveCount(1)
  rmSync(folder)
  await box.press('Enter')
  await expect.poll(() => isQuickShown(hearthside)).toBe(false)
  await expect(images).toHaveCount(0)
  await expect(error).toBeHidden()
  await hearthside.sidebar().getByText('what is this').click()
  await expect(hearthside.transcript()).toContainText('[images: 1]')

  // Alone.
  await press(hearthside, 'Alt+Space')
  await paste(100)
  await expect(images).toHaveCount(1)
  await box.press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('[images: 1]')
  await expect(hearthside.transcript()).not.toContainText('what is this')
})

test('health says what is there, and nothing private', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await openSettings(hearthside, 'Health')
  const health = page.getByRole('region', { name: 'Health' })
  await expect(health).toContainText('Electron')
  await expect(health).toContainText('Database')
  await app.evaluate(({ shell }) => {
    shell.showItemInFolder = (path) => {
      ;(globalThis as Record<string, unknown>).shown = path
    }
  })
  await health.getByRole('button', { name: 'Show log in Finder' }).click()
  const log = join(home, 'data/logs/backend.log')
  await expect.poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).shown)).toBe(log)
  await health.getByRole('button', { name: 'Copy report' }).click()
  await expect(health.getByRole('button', { name: 'Copied' })).toBeVisible()
  const report = await app.evaluate(({ clipboard }) => clipboard.readText())
  const [, version = 'none'] = /^Hearthside: (\S+ · [0-9a-f]{7,}, \d+ \w{3})\n/.exec(report) ?? []
  expect(readFileSync(log, 'utf8')).toContain(`started ${version}\n`)
  for (const word of [home, 'shop', 'test@example.com']) expect(report).not.toContain(word)
})

test('say so when the background process stops, and restart it', async ({ hearthside }) => {
  const { home, page } = hearthside
  await hearthside.send('a secret question')
  await expect(hearthside.transcript()).toContainText('Echo: a secret question')
  await killBackend(hearthside)
  await expect(page.getByRole('alert')).toContainText('background process stopped')
  await page.getByRole('button', { name: 'Restart' }).click()
  await expect(hearthside.sidebar()).toContainText('a secret question')
  const log = readFileSync(join(home, 'data/logs/backend.log'), 'utf8')
  expect(log).toMatch(/started .*\n.* stopped with code .*\n.* started /)
  expect(log).not.toContain('secret question')
})

test('start by itself again while nobody looks', async ({ hearthside }) => {
  const { app, page } = hearthside
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  const pid = () =>
    app.evaluate(({ app }) => app.getAppMetrics().find(({ name }) => name === 'Hearthside backend')?.pid ?? null)
  const before = await pid()
  await killBackend(hearthside)
  await expect.poll(async () => ![before, null].includes(await pid())).toBe(true)
  await app.evaluate(({ app }) => void app.emit('activate'))
  await expect(page.getByRole('navigation')).toContainText('shop')
})

test('a second quit waits for the first one', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  await hearthside.send('wait here')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-screen')).toBeVisible()
  await page.keyboard.type(`sh -c 'trap "" HUP TERM; echo $$ > pid; while :; do sleep 0.2; done'`)
  await page.keyboard.press('Enter')
  const file = join(project, 'pid')
  await expect.poll(() => existsSync(file) && Number(readFileSync(file, 'utf8'))).toBeGreaterThan(0)
  const pid = Number(readFileSync(file, 'utf8'))
  // Typed just before.
  await page.getByLabel('Message', { exact: true }).fill('half a thought')

  const closed = app.waitForEvent('close')
  await app.evaluate(({ app }) => void setTimeout(() => app.quit()))
  await new Promise((resolve) => setTimeout(resolve, 100))
  const visible = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.isVisible()))
  const wasVisible = await visible()
  // Whoever clicks the Dock icon or asks for Quick ask now would get a window that can do nothing.
  await app.evaluate(({ app }) => void app.emit('activate'))
  await app.evaluate(() => {
    const shared = globalThis as unknown as { tray: Electron.Tray; trayMenu: Electron.Menu }
    shared.tray.emit('right-click')
    shared.trayMenu.items.find(({ label }) => label === 'Quick Ask…')?.click()
  })
  const cameBack = await visible()
  await new Promise((resolve) => setTimeout(resolve, 300))
  await app.evaluate(({ app }) => void setTimeout(() => app.quit())).catch(() => {})
  await closed
  const isAlive = () => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  const survived = isAlive()
  if (survived) process.kill(pid, 'SIGKILL')
  await hearthside.launch()
  expect({ survived, wasVisible, cameBack }).toEqual({ survived: false, wasVisible: false, cameBack: false })
  await expect(hearthside.transcript()).toContainText('The app was quit while the agent was working.')
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toHaveValue('half a thought')
})

test('full screen comes back with the window, and after a restart', async ({ hearthside }) => {
  const run = (what: 'enter' | 'leave' | 'close') =>
    hearthside.app.evaluate(({ BrowserWindow }, what) => {
      const [window] = BrowserWindow.getAllWindows()
      if (what === 'close') window?.close()
      else window?.setFullScreen(what === 'enter')
    }, what)
  const state = () =>
    hearthside.app.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows()
      return { full: window?.isFullScreen(), visible: window?.isVisible() }
    })
  const file = join(hearthside.home, 'data/window.json')
  const kept = () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).fullScreen
  await run('enter')
  await expect.poll(kept).toBe(true)
  // It leaves full screen only to be hidden.
  await run('close')
  await expect.poll(state).toEqual({ full: false, visible: false })
  expect(kept()).toBe(true)
  await hearthside.app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(state).toEqual({ full: true, visible: true })

  await hearthside.restart()
  await expect.poll(state).toEqual({ full: true, visible: true })
  await run('leave')
  await expect.poll(kept).toBe(false)
  await run('close')
  await expect.poll(state).toEqual({ full: false, visible: false })
  await hearthside.app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(state).toEqual({ full: false, visible: true })
  await hearthside.restart()
  expect(await state()).toEqual({ full: false, visible: true })
})
