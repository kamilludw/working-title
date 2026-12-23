import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { _electron, type ElectronApplication, expect, type Locator, type Page, test } from '@playwright/test'

let dir: string
let app: ElectronApplication
let page: Page

const start = () => {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env as Record<string, string>
  return _electron.launch({
    args: ['.', `--user-data-dir=${join(dir, 'data')}`],
    env: { ...env, WORKING_TITLE_DRIVER: 'fake' },
  })
}
const launch = async () => {
  app = await start()
  page = await app.firstWindow()
}

const pickFolder = async (folder: string, trust: boolean) => {
  await app.evaluate(
    ({ dialog }, { folder, trust }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      dialog.showMessageBox = async () => ({ response: trust ? 0 : 1, checkboxChecked: false })
    },
    { folder, trust },
  )
  await page.getByRole('button', { name: 'Add project' }).click()
}
const send = async (text: string) => {
  await page.getByLabel('Message').fill(text)
  await page.getByLabel('Message').press('Enter')
}
const transcript = () => page.getByRole('log')
const sidebar = () => page.getByRole('navigation')
/** Not its Delete button. */
const row = (title: string) => sidebar().getByRole('button', { name: new RegExp(`^(Claude|Codex) ${title}`) })
const newThread = async () => {
  await page.getByRole('button', { name: 'New thread in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New thread' })).toBeVisible()
}

test.beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'working-title-')))
  await launch()
})
test.afterEach(async () => {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
})

test('add a project, chat, and pick up after a restart', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, false)
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, true)
  await newThread()
  await expect(page.getByPlaceholder('Ask Claude')).toBeVisible()
  await send('hello **there**')
  await expect(transcript()).toContainText('Echo: hello there')
  await expect(sidebar()).toContainText('hello **there**')

  await app.close()
  await launch()
  await row('hello \\*\\*there').click()
  await expect(page.getByPlaceholder('Ask Claude')).toBeVisible()
  await expect(transcript()).toContainText('Echo: hello there')
  await send('again')
  await expect(transcript()).toContainText('Resumed echo: again')
})

test('approve and decline a command', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await expect(card).toContainText('make test')
  await expect(sidebar()).toContainText('Needs you')
  await card.getByRole('button', { name: 'Allow once' }).click()
  await expect(transcript()).toContainText('You chose accept')
  await expect(card).toBeHidden()

  await send('approve again')
  await card.getByRole('button', { name: 'Decline' }).click()
  await expect(transcript()).toContainText('You chose decline')
  await expect(sidebar()).not.toContainText('Needs you')
})

test('stop a turn, and keep working in another thread meanwhile', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('wait here')
  await expect(sidebar()).toContainText('Working')
  await newThread()
  await send('second')
  await expect(transcript()).toContainText('Echo: second')
  await row('wait here').click()
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(sidebar()).not.toContainText('Working')
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
})

test('recover from an agent crash and a page reload', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('crash now')
  await expect(transcript()).toContainText('The fake agent crashed.')
  await expect(sidebar()).toContainText('Failed')
  await send('still there?')
  await expect(transcript()).toContainText('Resumed echo: still there?')
  await page.reload()
  await row('crash now').click()
  await expect(transcript()).toContainText('Resumed echo: still there?')
})

test('keep drafts, the focus and the end of the transcript', async () => {
  const message = page.getByLabel('Message')
  await pickFolder(dir, true)
  await newThread()
  await expect(message).toBeFocused()
  await send('approve this')
  await page.getByRole('button', { name: 'Allow once' }).press('Enter')
  await expect(message).toBeFocused()

  await message.fill('half a thought')
  await newThread()
  await expect(message).toHaveValue('')
  await send(`long\n${'line\n'.repeat(200)}`)
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  // Done once the page has noticed, as it always has when a person scrolls.
  await transcript().evaluate(
    (log) =>
      new Promise((resolve) => {
        log.parentElement?.addEventListener('scroll', resolve, { once: true })
        log.parentElement?.scrollTo({ top: 0 })
      }),
  )
  await send('the newest message')
  await expect(page.getByText('Echo: the newest message')).toBeInViewport()

  await row('approve this').click()
  await expect(message).toHaveValue('half a thought')
})

test('choose an agent, a model and how it works for each thread', async () => {
  const model = page.getByRole('button', { name: 'Model:' })
  const effort = page.getByRole('combobox', { name: 'Effort' })
  const [ultracode, fast] = ['Ultracode', 'Fast'].map((name) => page.getByRole('switch', { name })) as [
    Locator,
    Locator,
  ]
  const pick = async (family: string, version: string) => {
    await model.click()
    await page.getByRole('menuitem', { name: family }).hover()
    await page.getByRole('menuitemradio', { name: version, exact: true }).click()
    await expect(page.getByRole('menu', { name: 'Model' })).toBeHidden()
  }
  await pickFolder(dir, true)
  await newThread()
  await expect(model).toHaveText(/Opus 5.6/)
  await expect(effort).toHaveValue('low')
  await expect(fast).toBeHidden()
  await effort.selectOption('max')
  await ultracode.check()
  await pick('Opus', '5.5')
  await send('settings please')
  await expect(transcript()).toContainText('{"model":"opus-5-5","effort":"max","speed":"standard","ultracode":true}')

  await pick('Sol', '6')
  await expect(page.getByPlaceholder('Ask Codex')).toBeVisible()
  await expect(ultracode).toBeHidden()
  await expect(effort).toHaveValue('high')
  await fast.check()
  await expect(row('settings please').getByRole('img', { name: 'Codex' })).toBeVisible()
  await send('go on')
  await expect(transcript()).toContainText('Codex takes over.')
  await expect(transcript()).toContainText('User: settings please')

  await newThread()
  await expect(model).toHaveText(/GPT-6-Sol/)
  await expect(fast).not.toBeChecked()
  await send('wait here')
  await expect(model).toBeDisabled()
  await expect(fast).toBeDisabled()
  await row('settings please').click()
  await expect(fast).toBeChecked()
})

test('add a second account, use it in a chat, and remove it', async () => {
  const sections = page.getByRole('navigation', { name: 'Settings' })
  const open = async () => {
    await page.getByRole('button', { name: 'Settings' }).click()
    await sections.getByRole('button', { name: 'Anthropic' }).click()
  }
  const back = () => sections.getByRole('button', { name: 'Back' }).click()
  const anthropic = page.getByRole('region', { name: 'Anthropic' })
  const account = (name: string) => anthropic.getByRole('listitem').filter({ hasText: name })
  const model = page.getByRole('button', { name: 'Model:' })
  const warning = page.getByText('also sends this chat’s earlier messages')
  await pickFolder(dir, true)
  await newThread()
  await send('private things')
  await expect(transcript()).toContainText('Echo: private things')
  await expect(model).toHaveText('Opus 5.6')

  await page.getByRole('button', { name: 'Settings' }).click()
  // The sections take the place of the threads.
  await expect(page.getByRole('navigation', { name: 'Threads' })).toBeHidden()
  await expect(sections.getByRole('button', { name: 'OpenAI' })).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('region', { name: 'OpenAI' })).toBeVisible()
  await sections.getByRole('button', { name: 'Local models' }).click()
  await expect(page.getByRole('region', { name: 'Local models' })).toContainText('Coming later')
  await sections.getByRole('button', { name: 'Providers' }).click()
  await expect(sections.getByRole('button', { name: 'Anthropic' })).toBeHidden()
  await sections.getByRole('button', { name: 'Providers' }).click()
  await sections.getByRole('button', { name: 'Anthropic' }).click()
  await expect(page.getByRole('region', { name: 'Local models' })).toBeHidden()
  await expect(account('Personal')).toContainText('me@home.example')
  await expect(account('Personal').getByRole('button', { name: 'Sign in' })).toBeHidden()
  await anthropic.getByRole('button', { name: 'Add account' }).click()
  await expect(anthropic.getByLabel('New name')).toBeFocused()
  await expect(anthropic.getByLabel('New name')).toHaveValue('Work')
  await page.keyboard.type('Acme')
  await page.keyboard.press('Enter')
  await expect(anthropic.getByRole('button', { name: 'Add account' })).toBeHidden()
  await expect(account('Acme')).toContainText('Not signed in')

  await back()
  await model.click()
  const group = page.getByRole('group', { name: 'Claude · Acme' })
  await expect(group).toContainText('Claude is not signed in. Sign in under Settings.')
  await page.keyboard.press('Escape')

  await app.evaluate(({ clipboard }) => {
    // The real one belongs to whoever is using this computer.
    clipboard.writeText = async (text) => void Object.assign(clipboard, { copied: text })
  })
  await open()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await account('Acme').getByRole('button', { name: 'Copy link' }).click()
  await expect
    .poll(() => app.evaluate(({ clipboard }) => (clipboard as unknown as { copied?: string }).copied))
    .toBe('https://example.com/sign-in')
  await account('Acme').getByRole('button', { name: 'Cancel' }).click()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await expect(account('Acme')).toContainText('Waiting for the browser')
  // Leaving cancels it too.
  await back()
  await model.click()
  await expect(group).toContainText('Claude is not signed in. Sign in under Settings.')
  await page.keyboard.press('Escape')
  await open()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await page.getByLabel('Code', { exact: true }).fill('nonsense')
  await page.getByLabel('Code', { exact: true }).press('Enter')
  await expect(account('Acme')).toContainText('nonsense is not the code.')
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await account('Acme').getByRole('button', { name: 'Send' }).click()
  await expect(account('Acme')).toContainText('me@work.example')
  await expect(page.getByLabel('Code', { exact: true })).toBeHidden()

  await back()
  await expect(model).toHaveText('Opus 5.6 · Personal')
  await expect(warning).toBeHidden()
  await model.click()
  await group.getByRole('menuitem', { name: 'Haiku' }).click()
  await group.getByRole('menuitemradio', { name: '5.5' }).click()
  await expect(model).toHaveText('Haiku 5.5 · Acme')
  await expect(warning).toContainText('to Claude · Acme.')
  await send('settings go on')
  await expect(transcript()).toContainText('Claude · Acme takes over.')
  await expect(transcript()).toContainText('User: private things')
  await expect(warning).toBeHidden()

  await open()
  await account('Acme').getByRole('button', { name: 'Remove Acme' }).click()
  await expect(account('Acme')).toBeHidden()
  await back()
  await expect(model).toHaveText('Account removed')
  await send('still there?')
  await expect(page.getByRole('alert')).toContainText('This account was removed. Pick another one.')
  await expect(page.getByLabel('Message')).toHaveValue('still there?')
  await model.click()
  await page.getByRole('menuitem', { name: 'Haiku' }).click()
  await page.getByRole('menuitemradio', { name: '5.5' }).click()
  await expect(model).toHaveText('Haiku 5.5')
  await page.getByLabel('Message').press('Enter')
  await expect(transcript()).toContainText('Claude takes over.')
})

test('reach a version in a straight line across other families', async () => {
  const centre = async (role: 'menuitem' | 'menuitemradio', name: string) => {
    const box = await page.getByRole(role, { name, exact: true }).boundingBox()
    if (!box) throw new Error(`${name} is not shown`)
    return [box.x + box.width / 2, box.y + box.height / 2] as const
  }
  const model = page.getByRole('button', { name: 'Model:' })
  await pickFolder(dir, true)
  await newThread()
  await model.click()
  await expect(page.getByRole('menuitemradio', { name: '5.5' })).toBeVisible()
  await page.mouse.move(...(await centre('menuitem', 'Opus 5.6')))
  await page.mouse.move(...(await centre('menuitemradio', '5.5')), { steps: 15 })
  await page.mouse.down()
  await page.mouse.up()
  await expect(model).toHaveText(/Opus 5.5/)
})

test('choose a model with the keyboard, and one of three speeds', async () => {
  const model = page.getByRole('button', { name: 'Model:' })
  await pickFolder(dir, true)
  await newThread()
  await model.focus()
  for (let held = 0; held < 4; held++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(page.getByRole('menuitem', { name: 'Opus' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('menuitem', { name: 'Sol' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(model).toHaveText(/GPT-5.6-Sol/)
  await expect(model).toBeFocused()
  await page.getByText('Ultrafast').click()
  await expect(page.getByRole('radio', { name: 'Ultrafast' })).toBeChecked()

  await model.press('Enter')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('menuitem', { name: 'Sol' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(model).toBeFocused()
})

test('collapse a project, delete threads and then the project', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  for (const title of ['third', 'second']) {
    await newThread()
    await send(title)
    await expect(row(title)).toBeVisible()
  }
  await page.mouse.move(600, 300)
  await expect(sidebar().getByRole('button', { name: 'Delete third' })).toHaveCSS('opacity', '1')
  const icons = sidebar().locator('header button[aria-label]')
  await expect(icons.first()).toHaveAccessibleName(/^New thread in/)
  await expect(icons.nth(1)).toHaveAccessibleName(/^Open the folder/)
  await expect(icons.nth(2)).toHaveAccessibleName(/^Rename/)
  await expect(icons.last()).toHaveAccessibleName(/^Delete/)
  await expect(icons.last()).toHaveCSS('opacity', '1')
  const project = sidebar().getByRole('button', { expanded: true })
  await project.click()
  await expect(row('second')).toBeHidden()
  await expect(sidebar()).toContainText('Needs you')

  await app.close()
  await launch()
  await expect(sidebar().getByRole('button', { expanded: false })).toBeVisible()
  await sidebar().getByRole('button', { expanded: false }).click()
  await row('second').click()

  // The next one moves up under the pointer, but must survive the second click.
  await sidebar().getByRole('button', { name: 'Delete second' }).hover()
  await page.mouse.down()
  await page.mouse.up()
  await expect(row('second')).toBeHidden()
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.waitForTimeout(300)
  await expect(page.getByText('Pick a thread, or start a new one.')).toBeVisible()
  await expect(row('third')).toBeVisible()
  await sidebar().getByRole('button', { name: 'Delete third' }).press('Enter')
  await expect(row('third')).toBeHidden()
  await expect(sidebar().getByRole('button', { name: 'New thread in' })).toBeFocused()

  const answer = (response: number) =>
    app.evaluate(({ dialog }, response) => {
      dialog.showMessageBox = async () => ({ response, checkboxChecked: false })
    }, response)
  const remove = sidebar().getByRole('button', { name: `Delete ${basename(dir)}` })
  await answer(1)
  await remove.click()
  await expect(row('approve this')).toBeVisible()
  await answer(0)
  await remove.click()
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await expect(sidebar().getByRole('button')).toHaveText(['Add project', ''])
  await expect(sidebar().getByRole('button', { name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add project' })).toBeFocused()
  expect(existsSync(dir)).toBe(true)
})

test('rename threads and projects', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('first')
  const field = page.getByRole('textbox', { name: 'New name' })
  /** The menu is the system's own, so choose from it in the main process. */
  const choose = async (target: Locator, label: string | null) => {
    await app.evaluate(({ Menu }, label) => {
      Menu.prototype.popup = function (options) {
        if (label !== null) this.items.find((item) => item.label === label)?.click()
        options?.callback?.()
      }
    }, label)
    await target.click({ button: 'right' })
    if (label !== null) await expect(field).toBeFocused()
  }

  await choose(row('first'), null)
  // The answer takes a moment.
  await page.waitForTimeout(300)
  await expect(field).toBeHidden()
  await choose(row('first'), 'Rename')
  await expect(field).toHaveValue('first')
  await page.keyboard.type('  Renamed ')
  await page.keyboard.press('Enter')
  await expect(row('Renamed')).toBeFocused()
  await expect(page.getByRole('heading', { level: 1, name: 'Renamed' })).toBeVisible()

  const project = sidebar().getByRole('button', { expanded: true })
  await choose(project, 'Rename')
  await page.keyboard.type('Never')
  await page.keyboard.press('Escape')
  await expect(project).toHaveText(new RegExp(basename(dir)))
  await choose(project, 'Rename')
  await page.keyboard.type('My project')
  // Clicking elsewhere keeps the new name.
  await page.getByLabel('Message').click()
  await expect(project).toHaveText(/My project/)
  await expect(page.getByLabel('Message')).toBeFocused()

  // The buttons stay where they are, so that a double click doesn't hit another one.
  await sidebar().getByRole('button', { name: 'Rename My project' }).dblclick()
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('My project')
  await page.keyboard.type('Our project')
  await sidebar().getByRole('button', { name: 'Rename My project' }).click()
  await expect(field).toHaveValue('Our project')
  await page.keyboard.press('Enter')
  await expect(project).toHaveText(/Our project/)
  await sidebar().getByRole('button', { name: 'Rename Renamed' }).press('Enter')
  await expect(field).toHaveValue('Renamed')
  await page.keyboard.press('Escape')
  await expect(row('Renamed')).toBeFocused()
  await expect(row('')).toHaveCount(1)

  const header = page.getByRole('main').locator('header')
  await expect(header.getByRole('img', { name: 'Claude' })).toBeVisible()
  await expect(header).toHaveText('Renamed')
  const pencil = page.getByRole('main').getByRole('button', { name: 'Rename' })
  // Or a click would drag the window.
  await expect(pencil).toHaveCSS('-webkit-app-region', 'no-drag')
  await page.getByLabel('Message').fill('unsent')
  await pencil.click()
  await expect(field).toHaveCSS('-webkit-app-region', 'no-drag')
  await page.keyboard.type('From the header')
  // Held down: must not send the draft that gets the focus.
  for (let held = 0; held < 4; held++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(row('From the header')).toBeVisible()
  await expect(page.getByLabel('Message')).toBeFocused()
  await expect(page.getByLabel('Message')).toHaveValue('unsent')

  // A second field, opened before the first one's name arrived, must not bring the old name back.
  await pencil.click()
  await page.keyboard.type('Newest name')
  await sidebar().getByRole('button', { name: 'Rename From the header' }).click()
  await expect(field).toHaveValue('Newest name')
  await page.getByLabel('Message').click()
  await expect(row('Newest name')).toBeVisible()
  await page.waitForTimeout(300)
  await expect(row('Newest name')).toBeVisible()

  await app.close()
  await launch()
  await expect(row('Newest name')).toBeVisible()
  await expect(sidebar()).toContainText('Our project')
})

test('the sidebar has room for the status, and fits a small window', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  await expect(sidebar()).toContainText('Needs you')
  await sidebar().getByRole('button', { expanded: true }).click()
  await expect(sidebar()).toContainText('Needs you')
  const name = await sidebar().getByText(basename(dir), { exact: true }).boundingBox()
  expect(name?.width).toBeGreaterThan(20)

  const long = join(dir, 'a-project-name-that-is-much-too-long-for-a-small-window')
  mkdirSync(long)
  await pickFolder(long, true)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(700, 500))
  await expect.poll(async () => (await sidebar().boundingBox())?.width).toBeCloseTo(280, 0)
})

test('widen the sidebar to its longest name, up to 40% of the window', async () => {
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? 0)
  const cut = (title: string) =>
    row(title)
      .getByText(title)
      .evaluate((name) => name.scrollWidth > name.clientWidth)
  await expect(sidebar()).toBeVisible()
  expect(await width()).toBe(180)
  await pickFolder(dir, true)
  await newThread()
  const before = await width()
  const title = 'wait for a name of about forty letters'
  await send(title)
  await expect(row(title)).toBeVisible()
  expect(await cut(title)).toBe(false)
  const wide = await width()
  expect(wide).toBeGreaterThan(before)
  // The status has its own place, so that it doesn't move everything.
  await expect(sidebar()).toContainText('Working')
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(sidebar()).not.toContainText('Working')
  expect(await width()).toBe(wide)

  const tooLong = 'WWWW '.repeat(11).trim()
  await newThread()
  await send(tooLong)
  await expect(row(tooLong)).toBeVisible()
  expect(await cut(tooLong)).toBe(true)
  expect(await width()).toBe(Math.round((await page.evaluate(() => innerWidth)) * 0.4))
  await sidebar()
    .getByRole('button', { name: `Delete ${tooLong}` })
    .click()
  await expect(row(tooLong)).toBeHidden()
  expect(await width()).toBe(wide)
})

test('renaming the longest name moves nothing', async () => {
  const folder = join(dir, 'a-rather-long-project-name-for-a-folder')
  mkdirSync(folder)
  await pickFolder(folder, true)
  await newThread()
  const field = page.getByRole('textbox', { name: 'New name' })
  const rename = sidebar().getByRole('button', { name: 'Rename a-rather' })
  const before = await rename.boundingBox()
  expect((await sidebar().boundingBox())?.width).toBeGreaterThan(250)
  await rename.dblclick()
  await expect(field).toBeFocused()
  await page.keyboard.type('x')
  expect(await rename.boundingBox()).toEqual(before)
})

test('shrink the sidebar when a name gets shorter', async () => {
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? 0)
  await pickFolder(dir, true)
  await newThread()
  await send('a name of about forty letters, so wide')
  await expect(row('a name of')).toBeVisible()
  const wide = await width()
  // From the header, so that both places count.
  await page.getByRole('main').getByRole('button', { name: 'Rename' }).click()
  await page.keyboard.type('short')
  await page.keyboard.press('Enter')
  await expect(row('short')).toBeVisible()
  await expect.poll(width).toBeLessThan(wide)
  const fitted = await width()
  await app.close()
  await launch()
  await expect(row('short')).toBeVisible()
  expect(await width()).toBe(fitted)
})

test('a click that ends a rename still counts when the sidebar shrinks', async () => {
  const width = async () => (await sidebar().boundingBox())?.width ?? 0
  await pickFolder(dir, true)
  await newThread()
  await send('a name of about forty letters, so wide')
  await expect(row('a name of')).toBeVisible()
  const wide = await width()
  await sidebar().getByRole('button', { name: 'Rename a name of' }).click()
  await page.keyboard.type('short')
  await page.getByRole('button', { name: 'New thread in' }).hover()
  await page.mouse.down()
  // Longer than saving a name takes.
  await page.waitForTimeout(300)
  await page.mouse.up()
  await expect(row('New thread')).toBeVisible()
  await expect(row('short')).toBeVisible()
  await expect.poll(width).toBeLessThan(wide)
})

test('open a project folder in the file manager', async () => {
  const opened = () => app.evaluate(() => (globalThis as unknown as { opened: Array<string> }).opened)
  await app.evaluate(({ shell }) => {
    const opened: Array<string> = []
    Object.assign(globalThis, { opened })
    shell.openPath = async (path) => {
      opened.push(`open ${path}`)
      return ''
    }
    shell.showItemInFolder = (path) => void opened.push(`show ${path}`)
  })
  const [folder, bundle] = [join(dir, 'website'), join(dir, 'Tool.app')]
  for (const path of [folder, bundle]) {
    mkdirSync(path)
    await pickFolder(path, true)
    await expect(sidebar()).toContainText(basename(path))
  }
  const open = (name: string) => sidebar().getByRole('button', { name: `Open the folder of ${name}` })
  await open('website').click()
  // Opening an app would run it.
  await open('Tool.app').click()
  await expect.poll(opened).toEqual([`open ${folder}`, `show ${bundle}`])
  await page.waitForTimeout(300)
  await expect(page.getByRole('alert')).toBeHidden()

  rmSync(folder, { recursive: true })
  await open('website').click()
  await expect(page.getByRole('alert')).toContainText(`${folder} is not there any more.`)
  expect(await opened()).toHaveLength(2)
})

test('only the list scrolls when there are many threads', async () => {
  await pickFolder(dir, true)
  await newThread()
  for (let count = 2; count <= 30; count++) {
    await page.getByRole('button', { name: 'New thread in' }).click()
    await expect(row('New thread')).toHaveCount(count)
  }
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0)
})

test('move to the menu bar when the window closes, and back', async () => {
  test.skip(process.platform !== 'darwin')
  await pickFolder(dir, true)
  await newThread()
  await send('wait here')
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
  await page.getByLabel('Message').fill('unsent')
  const state = () =>
    app.evaluate(({ app, BrowserWindow }) => {
      const { tray } = globalThis as unknown as { tray?: Electron.Tray }
      return {
        window: BrowserWindow.getAllWindows()[0]?.isVisible(),
        dock: app.dock?.isVisible(),
        tray: tray !== undefined && !tray.isDestroyed(),
      }
    })
  await app.evaluate(({ BrowserWindow, Tray }) => {
    const { on } = Tray.prototype
    Tray.prototype.on = function (this: Electron.Tray, ...args: Parameters<typeof on>) {
      Object.assign(globalThis, { tray: this })
      return on.apply(this, args)
    } as typeof on
    BrowserWindow.getAllWindows()[0]?.close()
  })
  await expect.poll(state).toEqual({ window: false, dock: false, tray: true })
  await app.evaluate(() => (globalThis as unknown as { tray: Electron.Tray }).tray.emit('click'))
  await expect.poll(state).toEqual({ window: true, dock: true, tray: false })
  await expect(page.getByLabel('Message')).toHaveValue('unsent')
  await expect(page.getByLabel('Message')).toBeFocused()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()

  // Opened and closed again at once, before a slow Dock icon is there.
  await page.waitForTimeout(1_100)
  await app.evaluate(({ app, BrowserWindow }) => {
    const { dock } = app
    const show = dock?.show.bind(dock)
    if (dock && show)
      dock.show = async () => {
        await show()
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    BrowserWindow.getAllWindows()[0]?.close()
  })
  await expect.poll(state).toEqual({ window: false, dock: false, tray: true })
  await app.evaluate(async ({ BrowserWindow }) => {
    ;(globalThis as unknown as { tray: Electron.Tray }).tray.emit('click')
    await new Promise((resolve) => setTimeout(resolve, 100))
    BrowserWindow.getAllWindows()[0]?.close()
  })
  await page.waitForTimeout(1_500)
  expect(await state()).toEqual({ window: false, dock: false, tray: true })
})

test('bring back a crashed page when the window is opened again', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const contents = () =>
    app.evaluate(async ({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]?.webContents
      return !page || page.isCrashed() ? 'crashed' : await page.executeJavaScript('document.body.innerText')
    })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer())
  await expect.poll(contents).toBe('crashed')
  await app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(contents).toContain('Add a project folder to start.')
})

test('say so when the database is damaged', async () => {
  await app.close()
  writeFileSync(join(dir, 'data/data.db'), 'garbage '.repeat(1000))
  app = await start()
  await app.evaluate(({ dialog }) => {
    dialog.showErrorBox = () => {}
  })
  await app.waitForEvent('close')
})

test('the page is locked down', async () => {
  expect(await page.evaluate(() => typeof (globalThis as Record<string, unknown>).require)).toBe('undefined')
  expect(
    await page.evaluate(() =>
      fetch('https://example.com').then(
        () => 'loaded',
        () => 'blocked',
      ),
    ),
  ).toBe('blocked')
  const missing = await page.evaluate(() =>
    fetch('app://ui/../../package.json').then(
      (r) => r.status,
      () => 'blocked',
    ),
  )
  expect([404, 'blocked']).toContain(missing)
})
