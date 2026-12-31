import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type Hearthside, SOL, test } from './harness.ts'

/** Takes a folder of the test for the app's own source, which is a folder of whoever runs this. */
const takeAsSource = async ({ page, project }: Hearthside, folder = project) => {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir']
  const source = dirname(execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim())
  await page.route(/\.js$/, (route) => {
    const file = join(import.meta.dirname, '../../out/renderer', new URL(route.request().url()).pathname)
    const body = readFileSync(file, 'utf8').replaceAll(JSON.stringify(source), JSON.stringify(folder))
    return route.fulfill({ contentType: 'text/javascript', body })
  })
  await page.reload()
}
const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const outline = ({ page }: Hearthside) => page.getByTestId('pointed')
const press = ({ page }: Hearthside) => page.keyboard.press('ControlOrMeta+Shift+C')
const pointAt = async ({ page }: Hearthside, part: Locator) => {
  const box = await part.boundingBox()
  if (!box) throw new Error('It is not on screen.')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
}
const click = async ({ page }: Hearthside) => {
  await page.mouse.down()
  await page.mouse.up()
}
/** Not before the box has the focus, which it gets a moment after the text. */
const clear = async (hearthside: Hearthside) => {
  await expect(message(hearthside)).toBeFocused()
  await message(hearthside).fill('')
}
/** The line of the source that has a text. */
const lineOf = (file: string, text: string) =>
  readFileSync(join(import.meta.dirname, '../..', file), 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(text)) + 1

test('is only there with the app’s source among the projects', async ({ hearthside }) => {
  await press(hearthside)
  await expect(message(hearthside)).toBeVisible()
  await expect(outline(hearthside)).toHaveCount(0)
})

test('a click puts the place in the message box, and does nothing else', async ({ hearthside }) => {
  const { page } = hearthside
  await takeAsSource(hearthside)
  await hearthside.send('Fix the login')
  await expect(hearthside.transcript()).toContainText('Echo: Fix the login')
  const title = await page.getByRole('heading', { level: 1 }).innerText()
  const bin = page.getByRole('navigation').getByRole('button', { name: `Delete ${title}` })
  await press(hearthside)
  await expect(outline(hearthside)).toBeHidden()
  await pointAt(hearthside, bin)
  await expect(outline(hearthside)).toBeVisible()
  expect(await outline(hearthside).boundingBox()).toEqual(await bin.boundingBox())
  await click(hearthside)
  await expect(outline(hearthside)).toHaveCount(0)
  await expect(bin).toBeVisible()
  await expect(message(hearthside)).toBeFocused()
  const button = lineOf('src/renderer/Icon.tsx', '  <button')
  await expect(message(hearthside)).toHaveValue(
    new RegExp(
      `^“Delete ${title}”, src/renderer/Icon\\.tsx:${button}\\nin src/renderer/Sidebar\\.tsx:\\d+, built from [0-9a-f]{8}\\n\\n$`,
    ),
  )
  await page.keyboard.type('Only while the pointer is on the row')

  // The second one joins it. The header moves the window at any other time, and a part around takes its place with ↑.
  await press(hearthside)
  await pointAt(hearthside, page.getByRole('heading', { level: 1 }))
  await expect(outline(hearthside)).toBeVisible()
  const inner = await outline(hearthside).boundingBox()
  await page.keyboard.press('ArrowUp')
  expect((await outline(hearthside).boundingBox())?.width).toBeGreaterThanOrEqual(inner?.width ?? 0)
  await page.keyboard.press('ArrowDown')
  expect(await outline(hearthside).boundingBox()).toEqual(inner)
  await click(hearthside)
  await expect(message(hearthside)).toHaveValue(/on the row\n\n“[^”]+”, src\/renderer\/ThreadView\.tsx:\d+\nin /)

  // What an agent wrote is known by how it begins.
  await clear(hearthside)
  await press(hearthside)
  await pointAt(hearthside, hearthside.transcript().getByText('Echo: Fix the login'))
  await click(hearthside)
  await expect(message(hearthside)).toHaveValue(/^“Echo: Fix the login”, src\/renderer\/\w+\.tsx:\d+\n/)
})

test('a click beside a comparison leads to the message box of the open chat', async ({ hearthside }) => {
  await takeAsSource(hearthside)
  await hearthside.compare('say hello')
  await expect(hearthside.side(SOL)).toContainText('hello')
  await expect(message(hearthside)).toHaveCount(0)
  await press(hearthside)
  await pointAt(hearthside, hearthside.side(SOL).getByRole('button', { name: /^Keep / }))
  await click(hearthside)
  await expect(message(hearthside)).toBeFocused()
  await expect(message(hearthside)).toHaveValue(/^“Keep /)
})

test('works over a dialog, in a menu, in Settings and on what is off', async ({ hearthside }) => {
  const { page } = hearthside
  await takeAsSource(hearthside)
  await page.keyboard.press('ControlOrMeta+Shift+?')
  const dialog = page.locator('dialog[open]')
  await expect(dialog).toBeVisible()
  await press(hearthside)
  await pointAt(hearthside, dialog.getByText('Overview', { exact: true }))
  await expect(outline(hearthside)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(outline(hearthside)).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await press(hearthside)
  await click(hearthside)
  await expect(dialog).toHaveCount(0)
  await expect(message(hearthside)).toHaveValue(/^“Overview”, src\/renderer\/\w+\.tsx:\d+\n/)

  await clear(hearthside)
  const model = page.getByRole('button', { name: /^Model/ })
  await model.click()
  const menu = page.locator(':popover-open')
  await expect(menu).toBeVisible()
  await press(hearthside)
  await pointAt(
    hearthside,
    menu.getByRole('radio').or(menu.getByRole('menuitemradio')).or(menu.getByRole('button')).first(),
  )
  await expect(outline(hearthside)).toBeVisible()
  await click(hearthside)
  await expect(message(hearthside)).toHaveValue(/ModelMenu\.tsx:\d+/)
  await expect(menu).toHaveCount(0)

  await clear(hearthside)
  await press(hearthside)
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await expect(send).toBeDisabled()
  await pointAt(hearthside, send)
  await click(hearthside)
  await expect(message(hearthside)).toHaveValue(/^“Send”, /)

  await clear(hearthside)
  await page.keyboard.press('ControlOrMeta+,')
  await press(hearthside)
  await pointAt(hearthside, page.getByRole('main').getByRole('heading').first())
  await click(hearthside)
  await expect(message(hearthside)).toHaveValue(/^“[^”]+”, src\/renderer\/\w*Settings\w*\.tsx:\d+\n/)
})

test('from a chat of another project it goes to one message there, and back', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const source = join(hearthside.home, 'code/hearthside')
  mkdirSync(source)
  await takeAsSource(hearthside, source)
  await hearthside.app.evaluate(({ dialog }, source) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  }, source)
  await page.getByRole('button', { name: 'Add project' }).click()
  // It starts with a chat, which has a draft by now.
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await message(hearthside).fill('Two things')
  await page.keyboard.press('ControlOrMeta+[')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const elsewhere = await page.getByRole('heading', { level: 1 }).innerText()

  await press(hearthside)
  await pointAt(hearthside, page.getByRole('button', { name: 'Settings', exact: true }))
  await page.keyboard.press('Escape')
  await expect(outline(hearthside)).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(elsewhere)
  for (const name of ['Settings', 'Add project']) {
    await press(hearthside)
    await pointAt(hearthside, page.getByRole('button', { name, exact: true }))
    await click(hearthside)
    await expect(message(hearthside)).toHaveValue(new RegExp(`“${name}”`))
    if (name === 'Add project') continue
    await page.keyboard.press('ControlOrMeta+[')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(elsewhere)
  }
  await expect(message(hearthside)).toHaveValue(/^Two things\n\n“Settings”[\s\S]*“Add project”/)
})

test('Escape ends it and not the agent at work', async ({ hearthside }) => {
  const { page } = hearthside
  await takeAsSource(hearthside)
  await hearthside.send('wait here')
  await expect(hearthside.sidebar()).toContainText('Working')
  await message(hearthside).focus()
  await press(hearthside)
  await page.keyboard.press('Escape')
  await expect(outline(hearthside)).toHaveCount(0)
  await expect(hearthside.sidebar()).toContainText('Working')
  await press(hearthside)
  await press(hearthside)
  await expect(outline(hearthside)).toHaveCount(0)
  // Any other shortcut goes on as ever.
  await press(hearthside)
  await page.keyboard.press('ControlOrMeta+K')
  await expect(page.getByRole('dialog', { name: 'Commands and chats' })).toBeVisible()
  await expect(outline(hearthside)).toHaveCount(0)
})
