import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { drawLate, expect, type Hearthside, test } from './harness.ts'

type Offered = { offered: Array<string> | null }

/** In the second word of the message. */
const ON_WORD = 37

/** Right-clicks, and resolves to all that the menu offered, which is the system's own: `pick` is chosen in the main process. */
const rightClick = async (
  { app }: Hearthside,
  target: Locator,
  { pick = null, x, y = 20 }: { readonly pick?: string | null; readonly x?: number; readonly y?: number } = {},
) => {
  await app.evaluate(({ Menu }, pick) => {
    Object.assign(globalThis, { offered: null })
    Menu.prototype.popup = function (options) {
      Object.assign(globalThis, { offered: this.items.map(({ label, type }) => (type === 'separator' ? '-' : label)) })
      this.items.find(({ label }) => label === pick)?.click()
      options?.callback?.()
    }
  }, pick)
  await target.click({ button: 'right', ...(x !== undefined && { position: { x, y } }) })
  const offered = () => app.evaluate(() => (globalThis as unknown as Offered).offered)
  await expect.poll(offered).not.toBeNull()
  // Paste is there when the clipboard has something, which is that of whoever uses this computer.
  return ((await offered()) ?? []).filter((label) => label !== 'Paste')
}

/** Types a misspelt word and has it corrected. */
const mend = (hearthside: Hearthside, box: Locator) =>
  expect(async () => {
    // Words are checked a moment after they were typed, and not again once a click came first.
    await box.fill('')
    await box.pressSequentially('I recieve it ')
    await box.page().waitForTimeout(500)
    expect(await rightClick(hearthside, box, { x: ON_WORD, pick: 'receive' })).toContain('receive')
    await expect(box).toHaveValue('I receive it ', { timeout: 2_000 })
  }).toPass()

test('right-click on text', async ({ hearthside }) => {
  const { app, page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  await hearthside.send('hello world')
  const reply = hearthside.transcript().getByText('Echo: hello world')
  await reply.selectText()
  expect(await rightClick(hearthside, reply)).toEqual(['Copy', 'Quote', '-', 'Look Up'])

  await mend(hearthside, box)
  expect(await rightClick(hearthside, box, { x: ON_WORD })).toEqual(['Cut', 'Copy', 'Select All'])

  await box.press('Enter')
  await expect(hearthside.transcript().getByText('Echo: I receive it')).toBeVisible()

  // The app’s own menu, and only that.
  const chat = hearthside.sidebar().getByRole('button', { name: /^(Claude|Codex) hello world/ })
  expect((await rightClick(hearthside, chat))[0]).toBe('Rename')
  await page.waitForTimeout(300)
  expect(await app.evaluate(() => (globalThis as unknown as Offered).offered?.[0])).toBe('Rename')
})

test('quote passages of a chat in one message', async ({ hearthside }) => {
  const { app, page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const said = (text: string) => hearthside.transcript().getByText(text)
  await hearthside.send('First point.\n\nSecond [point](https://example.com/a).\n\nLast point.')
  await expect(said('Last point.').last()).toBeVisible()

  const first = said('Echo: First point.')
  await first.selectText()
  await rightClick(hearthside, first, { pick: 'Quote' })
  await expect(box).toBeFocused()
  await expect(box).toHaveValue('> Echo: First point.\n\n')
  await page.keyboard.type('Why?')

  // No letter may get lost meanwhile.
  await drawLate(page)
  // Down to the start of what comes next, as far as the browser is concerned.
  await said('Last point.').last().click({ clickCount: 3 })
  await page.keyboard.press('Meta+l')
  await page.keyboard.type('No.')
  await expect(box).toHaveValue('> Echo: First point.\n\nWhy?\n\n> Last point.\n\nNo.')

  // In the box there is nothing to quote, nor when all of the window is selected.
  await page.keyboard.press('Meta+l')
  await hearthside.transcript().click({ position: { x: 5, y: 5 } })
  await page.evaluate(() => document.execCommand('selectAll'))
  await page.keyboard.press('Meta+l')
  await expect(box).toHaveValue(/No\.$/)
  await box.press('Enter')
  await expect(said('> Last point.').first()).toBeVisible()

  const link = hearthside.transcript().getByRole('link', { name: 'point' })
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => void Object.assign(globalThis, { opened: url })
  })
  const menu = await rightClick(hearthside, link.last(), { pick: 'Open Link', x: 5, y: 8 })
  expect(menu).toEqual(['Copy', 'Quote', '-', 'Open Link', 'Copy Link', '-', 'Look Up'])
  expect(await app.evaluate(() => (globalThis as unknown as { opened: string }).opened)).toBe('https://example.com/a')
})

test('a source opens at what was quoted from it, and is copied without that', async ({ hearthside }) => {
  const { app } = hearthside
  await hearthside.send('They say “the most specific rule wins” ([Docs](https://example.com/a)).')
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => void Object.assign(globalThis, { opened: url })
  })
  const link = hearthside.transcript().getByRole('link', { name: 'Docs' }).last()
  await expect(link).toHaveAttribute('title', 'https://example.com/a')
  await link.click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as unknown as { opened?: string }).opened))
    .toBe('https://example.com/a#:~:text=the%20most%20specific%20rule%20wins')
  await rightClick(hearthside, link, { pick: 'Copy Link', x: 5, y: 8 })
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('https://example.com/a')
})

test('right-click in Quick ask', async ({ hearthside }) => {
  const { app } = hearthside
  await app.evaluate(() => {
    const shared = globalThis as unknown as { tray: Electron.Tray; trayMenu: Electron.Menu }
    shared.tray.emit('right-click')
    shared.trayMenu.items.find(({ label }) => label === 'Quick Ask…')?.click()
  })
  const found = () => app.windows().find((it) => it.url().endsWith('quick.html'))
  await expect.poll(() => found() !== undefined).toBe(true)
  const box = found()?.getByLabel('Message')
  if (!box) throw new Error('no window')
  await mend(hearthside, box)
})

test('right-click in a terminal and in a file', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.panel('Files')
  await page.getByRole('treeitem', { name: 'README.md' }).click()
  const heading = page.locator('.cm-line').first()
  expect(await rightClick(hearthside, heading, { x: 30, y: 8 })).toEqual(['Cut', 'Copy', 'Select All'])
  await hearthside.panel('Files')

  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
  await page.keyboard.press('Meta+j')
  const screen = page.locator('.xterm-screen')
  await expect(screen).toContainText('shop $')
  expect(await rightClick(hearthside, screen, { x: 10, y: 8 })).toEqual(['Copy'])
  const copied = await page.evaluate(() => {
    const clipboardData = new DataTransfer()
    const options = { bubbles: true, cancelable: true, clipboardData }
    document.activeElement?.dispatchEvent(new ClipboardEvent('copy', options))
    return clipboardData.getData('text/plain')
  })
  expect(copied).toBe('shop')

  // A program that takes the mouse may have a menu of its own there.
  await page.keyboard.type("printf '\\e[?1000h'; echo t''aken")
  await page.keyboard.press('Enter')
  await expect(screen).toContainText('taken')
  await app.evaluate(({ BrowserWindow }) => {
    Object.assign(globalThis, { offered: null })
    const tell = () => void Object.assign(globalThis, { offered: ['something'] })
    BrowserWindow.getAllWindows()[0]?.webContents.on('context-menu', tell)
  })
  await screen.click({ button: 'right', position: { x: 10, y: 8 } })
  await page.waitForTimeout(500)
  expect(await app.evaluate(() => (globalThis as unknown as Offered).offered)).toBeNull()
})

test('right-click in a file that is only to read', async ({ hearthside }) => {
  const { page } = hearthside
  const path = join(hearthside.home, 'report.md')
  await hearthside.send(`outside ${path}`)
  await page.getByText(`Changed ${path}`).click()
  await page.getByRole('button', { name: path, exact: true }).click()
  const line = page.getByRole('region', { name: 'File', exact: true }).locator('.cm-line').first()
  expect(await rightClick(hearthside, line, { x: 30, y: 8 })).toEqual(['Copy', '-', 'Look Up'])
})
