import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const button = ({ page }: Hearthside, name: string) => page.getByRole('button', { name, exact: true })
const openProject = (hearthside: Hearthside) =>
  hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()

test('delete chats one after another with the keyboard', async ({ hearthside }) => {
  const { page } = hearthside
  const remove = (name: string) => button(hearthside, `Delete ${name}`)
  for (const name of ['one', 'two', 'three', 'four']) {
    if (name !== 'one') await hearthside.newThread()
    await hearthside.send(`/rename ${name}`)
    await hearthside.send('hello')
    await expect(hearthside.transcript()).toContainText('Echo: hello')
  }
  // Newest first, and the open one is `four`.
  await remove('three').focus()
  await page.keyboard.down('Enter')
  await expect(remove('three')).toBeHidden()
  await expect(remove('two')).toBeFocused()
  // Held too long.
  await page.keyboard.down('Enter')
  await page.waitForTimeout(300)
  await expect(remove('two')).toBeFocused()
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  await expect(remove('one')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(remove('one')).toBeHidden()
  await expect(remove('four')).toBeFocused()
  // The last one, while it isn't open.
  await openProject(hearthside)
  await remove('four').press('Enter')
  await expect(remove('four')).toBeHidden()
  // The project's page has one with the same name.
  await expect(hearthside.sidebar().getByRole('button', { name: 'New chat in shop' })).toBeFocused()
})

test('the focus goes on from what is deleted above the message box', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('wait')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await hearthside.send('first')
  await hearthside.send('second')
  const remove = page.getByRole('button', { name: 'Delete queued' })
  await expect(remove).toHaveCount(2)
  await remove.first().press('Enter')
  await expect(remove).toHaveCount(1)
  await expect(remove).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(remove).toHaveCount(0)
  await expect(message(hearthside)).toBeFocused()
  await button(hearthside, 'Stop').click()
  await expect(button(hearthside, 'Stop')).toBeHidden()

  await page.keyboard.press('Meta+k')
  await page.keyboard.type('follow up')
  await page.keyboard.press('Enter')
  await page.getByRole('dialog', { name: 'Follow up' }).getByLabel('Message').fill('did it pass?')
  await page.keyboard.press('Meta+Enter')
  await expect(page.getByRole('dialog', { name: 'Follow up' })).toBeHidden()
  await button(hearthside, 'Delete follow-up').press('Enter')
  await expect(button(hearthside, 'Delete follow-up')).toBeHidden()
  await expect(message(hearthside)).toBeFocused()

  await hearthside.send('serve')
  const stop = button(hearthside, 'Stop pnpm dev')
  await stop.press('Enter')
  await expect(stop).toBeHidden()
  await expect(message(hearthside)).toBeFocused()

  await hearthside.app.evaluate(({ shell }) => {
    shell.openPath = async () => 'No such folder'
  })
  await button(hearthside, 'Open the folder of shop').press('Enter')
  await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).press('Enter')
  await expect(page.getByRole('alert')).toBeHidden()
  await expect(message(hearthside)).toBeFocused()
})

test('a held Enter deletes one, not the next ones too', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('wait')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  for (const text of ['first', 'second', 'third']) await hearthside.send(text)
  const remove = page.getByRole('button', { name: 'Delete queued' })
  await expect(remove).toHaveCount(3)
  await remove.first().focus()
  await page.keyboard.down('Enter')
  await expect(remove).toHaveCount(2)
  await expect(remove.first()).toBeFocused()
  await page.keyboard.down('Enter')
  await page.waitForTimeout(500)
  await expect(remove).toHaveCount(2)
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  await expect(remove).toHaveCount(1)
})

test('a message that goes by itself does not give the focus to the next one', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('wait')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  // Once the first of them is over, the next one goes.
  for (const text of ['hold', 'first', 'wait', 'third']) await hearthside.send(text)
  const remove = page.getByRole('button', { name: 'Delete queued' })
  await expect(remove).toHaveCount(4)
  await button(hearthside, 'Stop').click()
  await button(hearthside, 'Send queued').click()
  await expect(remove).toHaveCount(3)
  await remove.first().press('Enter')
  await expect(remove).toHaveCount(2)
  await expect(remove.first()).toBeFocused()
  hearthside.goOn()
  await expect(remove).toHaveCount(1)
  await page.waitForTimeout(300)
  await expect(remove).not.toBeFocused()
})

test('the focus stays in a list whose form closes or whose row goes', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Templates')
  await expect(button(hearthside, 'Add template')).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.type('Tidy')
  await page.getByLabel('Template message').fill('Tidy up')
  // In a box with several lines, Enter is for the next one.
  await page.keyboard.press('Meta+Enter')
  await expect(button(hearthside, 'Add template')).toBeFocused()
  await button(hearthside, 'Add template').press('Enter')
  await page.keyboard.type('Ship')
  await page.getByLabel('Template message').fill('Ship it')
  await page.keyboard.press('Meta+Enter')
  await expect(button(hearthside, 'Add template')).toBeFocused()
  await button(hearthside, 'Change Tidy').press('Enter')
  await button(hearthside, 'Cancel').press('Enter')
  await expect(button(hearthside, 'Change Tidy')).toBeFocused()
  // The real question takes the focus from the window for a while.
  await hearthside.app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      return { response: 0, checkboxChecked: false }
    }
  })
  await button(hearthside, 'Delete Tidy').press('Enter')
  await button(hearthside, 'Delete Tidy').evaluate((it) => {
    it.blur()
    it.focus()
  })
  await expect(button(hearthside, 'Delete Tidy')).toBeHidden()
  await expect(button(hearthside, 'Delete Ship')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(button(hearthside, 'Delete Ship')).toBeHidden()
  await expect(button(hearthside, 'Add template')).toBeFocused()

  await hearthside.openRow('Schedules')
  await button(hearthside, 'Add schedule').press('Enter')
  await page.keyboard.type('Checks')
  await page.getByLabel('First message').fill('Look at the logs')
  await page.keyboard.press('Meta+Enter')
  await expect(button(hearthside, 'Add schedule')).toBeFocused()
  await button(hearthside, 'Delete Checks').press('Enter')
  await expect(button(hearthside, 'Add schedule')).toBeFocused()
})

test('the focus stays where it is in Settings', async ({ hearthside }) => {
  const { page } = hearthside
  const section = (name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true })
  await page.keyboard.press('Meta+,')
  await section('Permissions').click()
  const memory = page.getByRole('switch', { name: 'Memory' })
  await expect(memory).not.toBeChecked()
  await memory.press('Space')
  await expect(memory).toBeChecked()
  await expect(memory).toBeFocused()
  await page.keyboard.press('Space')
  await expect(memory).not.toBeChecked()

  await section('Notifications').click()
  const sound = page.getByRole('switch', { name: 'Sound' })
  const before = await sound.isChecked()
  await sound.press('Space')
  await expect(sound).toBeChecked({ checked: !before })
  await expect(sound).toBeFocused()

  await section('Shared context').click()
  await button(hearthside, 'Add server').press('Enter')
  await button(hearthside, 'Cancel').press('Enter')
  await expect(button(hearthside, 'Add server')).toBeFocused()

  await page.getByRole('navigation').getByRole('button', { name: 'Anthropic' }).click()
  const rename = button(hearthside, 'Rename Work')
  const addAccount = async () => {
    await button(hearthside, 'Add account').click()
    await page.getByLabel('New name').press('Enter')
    await expect(rename).toBeFocused()
  }
  await addAccount()
  await button(hearthside, 'Remove Work').press('Enter')
  await expect(rename).toBeHidden()
  await expect(button(hearthside, 'Rename Personal')).toBeFocused()
  await addAccount()
  await button(hearthside, 'Sign in').press('Enter')
  await expect(rename).toBeFocused()
  await button(hearthside, 'Cancel').press('Enter')
  await expect(rename).toBeFocused()
})

test('what you type on a project’s page is saved however you leave it', async ({ hearthside }) => {
  const { page } = hearthside
  const field = (name: string) => page.getByLabel(name, { exact: true })
  const back = async () => {
    if (await page.getByRole('navigation', { name: 'Settings' }).isVisible()) await page.keyboard.press('Meta+[')
    else await openProject(hearthside)
  }
  for (const [row, name, keys, text] of [
    ['Setup', 'Setup command', 'Meta+1', 'pnpm install'],
    ['Check', 'Check command', 'Meta+Shift+d', 'pnpm test'],
    ['Branches', 'Ticket branches', 'Meta+,', 'x/{{ticket}}'],
    ['Tickets', 'Ticket address', 'Meta+[', 'https://example.com/{{TICKET}}'],
  ] as const) {
    await openProject(hearthside)
    await hearthside.openRow(row)
    await expect(field(name)).toBeFocused()
    await page.keyboard.type(text)
    await page.keyboard.press(keys)
    await expect(field(name)).toBeHidden()
    await back()
    await expect(field(name)).toHaveValue(text)
  }

  await button(hearthside, 'Rename').click()
  await field('New name').fill('store')
  await page.keyboard.press('Meta+1')
  await expect(hearthside.sidebar().getByRole('button', { name: 'store', exact: true })).toBeVisible()
  await button(hearthside, 'Rename').click()
  await field('New name').fill('Prices')
  await page.keyboard.press('Meta+Shift+d')
  await expect(hearthside.sidebar()).toContainText('Prices')
  await page.keyboard.press('Meta+1')
  await button(hearthside, 'Rename').click()
  await field('New name').fill('Not this')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+Shift+d')
  await expect(hearthside.sidebar()).toContainText('Prices')
  await expect(hearthside.sidebar()).not.toContainText('Not this')
})

test('Enter saves a field and stays in it', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Tickets')
  await hearthside.openRow('Check')
  const check = page.getByLabel('Check command')
  await hearthside.beforeAnswers(async () => {
    await check.fill('pnpm')
    await check.press('Enter')
    await page.keyboard.type(' test')
  })
  // The answer to the first one is there by then.
  const address = page.getByLabel('Ticket address')
  await address.fill('https://example.atlassian.net/browse/IT-3')
  await address.press('Enter')
  await expect(address).toHaveValue('https://example.atlassian.net/browse/{{TICKET}}')
  await expect(address).toBeFocused()
  await expect(check).toHaveValue('pnpm test')

  const alert = page.getByRole('alert')
  await address.fill('nowhere')
  await address.press('Enter')
  await expect(alert).toContainText('https address')
  await alert.getByRole('button', { name: 'Dismiss' }).press('Enter')
  await page.keyboard.press('Meta+1')
  await openProject(hearthside)
  await expect(address).toHaveValue('https://example.atlassian.net/browse/{{TICKET}}')
  await expect(alert).toBeHidden()
  await expect(check).toHaveValue('pnpm test')
})

test('the focus stays in the panel and in the terminal', async ({ hearthside }) => {
  const { page } = hearthside
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const isIn = (label: string) =>
    expect
      .poll(() => page.evaluate(() => document.activeElement?.closest('[data-area]')?.getAttribute('aria-label')))
      .toBe(label)
  hearthside.git('branch', 'old')
  hearthside.write('README.md', '# Mine\n')
  hearthside.write('new.md', 'New\n')
  await hearthside.panel('Changes')
  await panel.getByRole('button', { name: 'Stage all' }).press('Enter')
  await expect(panel.getByRole('button', { name: 'Unstage all' })).toBeVisible()
  await isIn('Changes')

  const branch = panel.getByRole('button', { name: 'Branch: ' })
  await branch.press('Enter')
  await page.getByRole('button', { name: 'Delete old' }).press('Enter')
  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText('old')
  await expect(branch).toBeFocused()
  await undo.getByRole('button', { name: 'Undo' }).press('Enter')
  await expect(undo).toBeHidden()
  await isIn('Changes')

  await panel.getByRole('button', { name: 'Stash', exact: true }).press('Enter')
  await expect(panel).toContainText('No changes')
  await isIn('Changes')

  await page.keyboard.press('Meta+Shift+j')
  const closers = page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: /^Close / })
  await expect(closers).toHaveCount(1)
  await page.keyboard.press('Meta+Shift+j')
  await expect(closers).toHaveCount(2)
  await closers.first().press('Enter')
  await expect(closers).toHaveCount(1)
  await isIn('Terminal')
})

test('a panel that covers the chat gets the keyboard', async ({ hearthside }) => {
  const { app, page } = hearthside
  const width = (width: number) =>
    app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setContentSize(width, 760), width)
  const panel = (name: string) => page.getByRole('complementary', { name }).locator(':focus')
  await width(1099)
  for (const [key, name] of [
    ['g', 'Changes'],
    ['e', 'Files'],
    ['r', 'Pull request'],
  ] as const) {
    await message(hearthside).click()
    await page.keyboard.press(`Meta+Shift+${key}`)
    await expect(panel(name)).toHaveCount(1)
    // A dialog gives it back there.
    await page.keyboard.press('Meta+Shift+k')
    await page.keyboard.press('Escape')
    await expect(panel(name)).toHaveCount(1)
    await page.keyboard.press(`Meta+Shift+${key}`)
    await expect(message(hearthside)).toBeFocused()
  }

  // Beside the chat it doesn't, until the window gets narrow.
  await width(1100)
  await page.keyboard.press('Meta+Shift+e')
  await expect(page.getByRole('complementary', { name: 'Files' })).toBeVisible()
  await expect(message(hearthside)).toBeFocused()
  await width(900)
  await expect(panel('Files')).toHaveCount(1)
  await page.keyboard.press('Meta+Shift+e')

  // Also from a link in the text, which has no box of its own.
  await hearthside.send('see https://example.com')
  const link = hearthside.transcript().getByRole('link', { name: 'https://example.com' }).last()
  await link.focus()
  await expect(link).toBeFocused()
  await page.keyboard.press('Meta+Shift+g')
  await expect(panel('Changes')).toHaveCount(1)
})

test('no button that goes or waits leaves the keyboard nowhere', async ({ hearthside }) => {
  const { page } = hearthside
  const main = page.locator('main :focus')
  const panel = page.locator('aside :focus')
  hearthside.write('README.md', '# The shop\n')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await button(hearthside, 'Save as template').click()
  await button(hearthside, 'Cancel').click()
  await expect(message(hearthside)).toBeFocused()
  await button(hearthside, 'Put the files back to how they were here').first().click()
  await button(hearthside, 'Close').click()
  await expect(message(hearthside)).toBeFocused()
  await button(hearthside, 'Open the project shop').click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('shop')
  await expect(main).toHaveCount(1)

  await page.keyboard.press('Meta+1')
  await hearthside.panel('Pull request')
  await button(hearthside, 'Try again').click()
  await expect(button(hearthside, 'Try again')).toBeEnabled()
  await expect(panel).toHaveCount(1)
  await hearthside.panel('Files')
  for (const name of ['README.md', 'data.csv']) hearthside.write(name, 'a,b\n')
  await page.getByRole('treeitem', { name: 'README.md' }).click()
  await button(hearthside, 'Close README.md').click()
  await expect(button(hearthside, 'Close README.md')).toBeHidden()
  await expect(panel).toHaveCount(1)

  await page.keyboard.press('Meta+,')
  await button(hearthside, 'Health').click()
  await button(hearthside, 'Check again').click()
  await expect(button(hearthside, 'Check again')).toBeFocused()
  await button(hearthside, 'Back').click()

  // The last chat, after which nothing on the page can have it.
  await page.keyboard.press('Meta+Shift+d')
  await page.getByRole('main').getByRole('button', { name: 'Archive hello' }).click()
  await expect(page.getByRole('main').getByRole('button')).toHaveCount(0)
  await expect(page.locator('nav :focus')).toHaveCount(1)
})

test('an answer that takes a while leaves the keyboard where you went', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const commit = page.getByLabel('Commit message')
  hearthside.write('README.md', '# The shop\n')
  await hearthside.panel('Changes')
  for (const text of ['Say ', 'when']) {
    await hearthside.send('approve both')
    await expect(page.getByRole('button', { name: 'Allow once' })).toHaveCount(2)
    await hearthside.beforeAnswers(async () => {
      await page.getByRole('button', { name: 'Allow once' }).first().click()
      await commit.click()
      await page.keyboard.press('End')
      await page.keyboard.type(text)
    })
    await expect(page.getByRole('button', { name: 'Allow once' })).toHaveCount(1)
    await expect(commit).toBeFocused()
    await page.getByRole('button', { name: 'Allow once' }).press('Enter')
    // Whoever stays gets the message box.
    await expect(message).toBeFocused()
  }
  await expect(commit).toHaveValue('Say when')

  await hearthside.send('approve both')
  await page.getByRole('button', { name: 'Allow once' }).first().click()
  await expect(page.getByRole('region', { name: 'Run the second command?' })).toBeFocused()
  await message.fill('Not like that')
  await page.getByRole('button', { name: 'Decline and say why' }).click()
  await expect(message).toBeFocused()

  await hearthside.send('busy')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  await hearthside.beforeAnswers(async () => {
    await page.getByRole('button', { name: 'Try again' }).click()
    await commit.click()
  })
  await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden()
  await page.waitForTimeout(500)
  await expect(commit).toBeFocused()
})

test('⇧Tab goes back to what asks something above the message box', async ({ hearthside }) => {
  const { page } = hearthside
  const permissions = page.getByLabel('Permissions')
  await message(hearthside).press('Shift+Tab')
  await expect(permissions).toHaveValue('plan')
  await message(hearthside).press('Shift+Tab')
  await expect(permissions).toHaveValue('ask')
  await message(hearthside).press('Shift+Tab')
  await hearthside.send('add search')
  await expect(button(hearthside, 'Build it')).toBeVisible()
  await message(hearthside).press('Shift+Tab')
  await expect(button(hearthside, 'In a new chat')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(button(hearthside, 'Build it')).toBeFocused()
  await expect(permissions).toHaveValue('plan')

  await hearthside.newThread()
  await hearthside.send('limit 3600')
  await expect(page.getByRole('region', { name: 'Plan limit' })).toBeVisible()
  await message(hearthside).press('Shift+Tab')
  await expect(page.getByRole('region', { name: 'Plan limit' }).getByRole('button').last()).toBeFocused()
})

test('⇧Tab switches Plan first when a limit offers nothing to press', async ({ hearthside }) => {
  // Nor is there another account to go on with.
  writeFileSync(join(hearthside.home, 'signed-out'), '')
  await hearthside.restart()
  const { page } = hearthside
  await hearthside.newThread()
  await hearthside.send('limit')
  const card = page.getByRole('region', { name: 'Plan limit' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button')).toHaveCount(0)
  await message(hearthside).press('Shift+Tab')
  await expect(page.getByLabel('Permissions')).toHaveValue('plan')
  await expect(message(hearthside)).toBeFocused()
})

test('⌘, and ⌘B leave Settings as they are', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('navigation').getByRole('button', { name: 'Usage', exact: true }).click()
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('region', { name: 'Usage', exact: true })).toBeVisible()
  await page.keyboard.press('Meta+b')
  await page.getByRole('navigation').getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeVisible()
  await page.keyboard.press('Meta+b')
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeHidden()
})

test('what is typed after a dialog closes goes on where it was', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  await message.click()
  await page.keyboard.type('a')
  for (const [shortcut, next] of [
    ['Meta+k', 'b'],
    ['Meta+p', 'c'],
  ] as const) {
    await page.keyboard.press(shortcut)
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(message).toBeFocused()
    await page.keyboard.type(next)
  }
  await expect(message).toHaveValue('abc')
})

test('what is typed after one dialog replaced another goes on where it was', async ({ hearthside }) => {
  const { page } = hearthside
  await message(hearthside).click()
  await page.keyboard.press('Meta+k')
  await expect(page.getByRole('dialog', { name: 'Commands and chats' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+k')
  await expect(page.getByRole('dialog', { name: 'Search all chats' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.keyboard.type('a')
  await expect(message(hearthside)).toHaveValue('a')
})

test('what is typed after Stop goes into the message box', async ({ hearthside }) => {
  const { page } = hearthside
  const stop = button(hearthside, 'Stop')
  await hearthside.send('wait')
  await stop.click()
  await page.keyboard.type('Rather ')
  await expect(stop).toBeHidden()
  await expect(hearthside.transcript()).toContainText('Stopped.')
  await page.keyboard.type('this')
  await expect(message(hearthside)).toHaveValue('Rather this')

  await hearthside.send('wait')
  await message(hearthside).fill('ab')
  await page.keyboard.press('ArrowLeft')
  await stop.click()
  await page.keyboard.type('-')
  await expect(message(hearthside)).toHaveValue('a-b')
})

test('a click on Send or Queue leaves the focus in the message box', async ({ hearthside }) => {
  for (const [name, text] of [
    ['Send', 'wait'],
    ['Queue', 'next'],
  ] as const) {
    await message(hearthside).fill(text)
    await button(hearthside, name).click()
    await expect(message(hearthside)).toHaveValue('')
    await expect(message(hearthside)).toBeFocused()
  }
  await message(hearthside).fill('/rename')
  await button(hearthside, 'Queue').click()
  await expect(hearthside.page.getByRole('textbox', { name: 'Name' })).toBeFocused()
})

test('a page without a message box has the keyboard after settings and a reload', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const inPage = () => page.evaluate(() => document.activeElement?.closest('main') !== null)
  for (const open of ['Overview', 'shop']) {
    await hearthside.sidebar().getByRole('button', { name: open, exact: true }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Templates', exact: true }).click()
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect.poll(inPage, `${open}, back`).toBe(true)
    await page.reload()
    await expect.poll(inPage, `${open}, reload`).toBe(true)
  }
})

test('an overview without chats leaves the keyboard where it was', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Delete / })
    .last()
    .click()
  await expect(page.getByText('No chats yet.')).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('shop')
  await page.keyboard.press('Meta+Shift+D')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
  await expect(page.getByText('No chats yet.')).toBeVisible()
  await expect(hearthside.sidebar().getByRole('button', { name: 'shop', exact: true })).toBeFocused()
})
