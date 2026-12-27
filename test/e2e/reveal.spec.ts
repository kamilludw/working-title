import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

const resize = ({ app }: Hearthside, width: number) =>
  app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 760), width)
const fillWithTerminal = async (hearthside: Hearthside) => {
  await hearthside.page
    .getByRole('region', { name: 'Terminal' })
    .getByRole('button', { name: 'Fill the window' })
    .click()
  await expect(box(hearthside)).toBeHidden()
}
const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const panel = ({ page }: Hearthside, name: string) => page.getByRole('complementary', { name })

test('a chat that is chosen or made is shown, also where a panel hides it', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await resize(hearthside, 900)
  await hearthside.panel('Changes')
  await expect(box(hearthside)).toBeHidden()
  await expect(page.getByRole('button', { name: 'Fill the window' })).toBeHidden()
  await page.getByRole('button', { name: 'New chat in' }).click()
  await expect(box(hearthside)).toBeVisible()

  await hearthside.panel('Changes')
  await hearthside.sidebar().getByText('hello', { exact: true }).click()
  await expect(hearthside.transcript()).toContainText('Echo: hello')

  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(box(hearthside)).toHaveValue(/^Review the changes/)
  await expect(box(hearthside)).toBeVisible()

  await resize(hearthside, 1400)
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await page.getByRole('button', { name: 'Review with Claude' }).click()
  await expect(box(hearthside)).toBeVisible()
  await expect(panel(hearthside, 'Changes')).toBeVisible()
})

test('what the terminal sends to the chat can be seen there', async ({ hearthside }) => {
  const { page } = hearthside
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
  await resize(hearthside, 900)
  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-rows')).toContainText('shop $')
  await hearthside.panel('Files')
  await expect(box(hearthside)).toBeHidden()
  await page.locator('.xterm-screen').dblclick({ position: { x: 12, y: 8 } })
  await page.getByRole('button', { name: 'Send to chat' }).click()
  await expect(box(hearthside)).toHaveValue(/shop/)
  await expect(box(hearthside)).toBeFocused()
})

/** Runs what ⌘K finds first. */
const command = async ({ page }: Hearthside, name: string) => {
  // A terminal keeps ⌘K for itself.
  await page.getByRole('button', { name: 'Settings', exact: true }).focus()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type(name)
  const first = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('option').first()
  await expect(first).toContainText(name)
  await page.keyboard.press('Enter')
}

test('a command shows the part of the window that it is about', async ({ hearthside }) => {
  const { page } = hearthside
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
  await resize(hearthside, 1400)
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const find = page.getByRole('textbox', { name: 'Find in chat' })
  const fill = async (part: string) => {
    await page.getByLabel(part, { exact: true }).getByRole('button', { name: 'Fill the window' }).click()
    await expect(box(hearthside)).toBeHidden()
  }
  await hearthside.panel('Changes')
  await fill('Changes')
  await command(hearthside, 'Find in chat')
  await expect(find).toBeFocused()
  await find.press('Escape')
  await fill('Changes')
  await page.keyboard.press('Control+Meta+ArrowUp')
  await expect(hearthside.transcript()).toBeVisible()

  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-rows')).toContainText('shop $')
  const terminal = page.getByRole('region', { name: 'Terminal' })
  await fill('Terminal')
  await command(hearthside, 'Find in chat')
  await expect(find).toBeFocused()
  await find.press('Escape')

  await fill('Terminal')
  await command(hearthside, 'Switch branch…')
  await expect(page.getByRole('searchbox', { name: 'Search branches' })).toBeFocused()
  await page.keyboard.press('Escape')
  await fill('Terminal')
  await command(hearthside, 'Fetch')
  await expect(panel(hearthside, 'Changes')).toBeVisible()

  await hearthside.panel('Files')
  await panel(hearthside, 'Files').getByRole('treeitem', { name: 'README.md' }).click()
  await expect(page.locator('.cm-content')).toBeFocused()
  await fill('Terminal')
  await command(hearthside, 'Word wrap')
  await expect(page.locator('.cm-content')).toBeVisible()
  for (const name of ['Format on save', 'Restart language servers']) {
    await fill('Terminal')
    await command(hearthside, name)
    await expect(page.locator('.cm-content')).toBeVisible()
  }
  await fill('Terminal')
  await command(hearthside, 'History of this file')
  await expect(panel(hearthside, 'Changes')).toBeVisible()
  await expect(terminal).toBeVisible()
})

test('a file that can’t be saved comes out from behind the terminal', async ({ hearthside }) => {
  const { app, page } = hearthside
  const editor = page.locator('.cm-content')
  const asks = panel(hearthside, 'Files').getByRole('alert')
  await resize(hearthside, 1400)
  await hearthside.panel('Files')
  await panel(hearthside, 'Files').getByRole('treeitem', { name: 'README.md' }).click()
  await expect(editor).toBeFocused()
  await page.keyboard.type('mine ')
  hearthside.write('README.md', 'agent\n')
  await expect(asks).toContainText('Changed on disk')
  await page.keyboard.press('Meta+j')
  await fillWithTerminal(hearthside)
  await page.keyboard.press('Meta+s')
  await expect(asks).toBeVisible()

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await fillWithTerminal(hearthside)
  await command(hearthside, 'Close file')
  await expect(asks).toBeVisible()

  await asks.getByRole('button', { name: 'Keep mine' }).click()
  await fillWithTerminal(hearthside)
  await page.keyboard.press('Meta+s')
  await expect.poll(() => readFileSync(join(hearthside.project, 'README.md'), 'utf8')).toContain('mine ')
  await expect(editor).toBeHidden()
})

test('a discard that is taken back is seen', async ({ hearthside }) => {
  const { page } = hearthside
  await resize(hearthside, 1400)
  hearthside.write('README.md', 'mine\n')
  await hearthside.panel('Changes')
  const changes = panel(hearthside, 'Changes')
  await changes.getByRole('button', { name: 'README.md', expanded: false }).click()
  await changes.getByRole('button', { name: 'Discard this change' }).click()
  await expect(changes.getByRole('region', { name: 'Undo' })).toBeVisible()
  await page.keyboard.press('Meta+j')
  await fillWithTerminal(hearthside)
  await command(hearthside, 'Undo: ')
  await expect(changes).toBeVisible()
  await expect(changes.getByLabel('Diff of README.md')).toContainText('mine')
})

test('Settings leaves the terminal as big as it is', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await page.keyboard.press('Meta+j')
  await fillWithTerminal(hearthside)
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeHidden()
  await page.keyboard.press('Meta+1')
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible()
  await expect(box(hearthside)).toBeHidden()
  // It hides what is asked for now.
  await page.keyboard.press('Meta+1')
  await expect(box(hearthside)).toBeVisible()
})

test('what goes to a chat is shown there, also while it is compared', async ({ hearthside }) => {
  const { page } = hearthside
  await resize(hearthside, 1400)
  await box(hearthside).fill('compare us')
  await page.getByRole('button', { name: 'Ask both' }).click()
  await expect(page.getByRole('region', { name: 'Codex', exact: true })).toContainText('Echo: compare us')
  await expect(box(hearthside)).toHaveCount(0)
  await hearthside.panel('Files')
  await panel(hearthside, 'Files').getByRole('treeitem', { name: 'README.md' }).click()
  await expect(page.locator('.cm-content')).toBeFocused()
  await page.keyboard.press('Meta+a')
  await page.keyboard.press('Meta+l')
  await expect(box(hearthside)).toHaveValue(/# Shop/)
  await expect(box(hearthside)).toBeFocused()
})

test('a new chat from the overview, and a project that is added is shown', async ({ hearthside }) => {
  const { app, page } = hearthside
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  await hearthside.send('hello')
  await expect(heading('hello')).toBeVisible()
  await page.keyboard.press('Meta+Shift+d')
  await expect(heading('Overview')).toBeVisible()
  await page.keyboard.press('Meta+n')
  await expect(heading('New chat')).toBeVisible()
  await expect(hearthside.sidebar().getByRole('region', { name: 'shop' })).toContainText('New chat')

  const blog = join(hearthside.home, 'code', 'blog')
  mkdirSync(blog)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, blog)
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('region', { name: 'blog' }).locator('[aria-current=true]')).toContainText(
    'New chat',
  )
  await page.keyboard.press('Meta+Shift+d')
  await expect(heading('Overview')).toBeVisible()
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(heading('blog')).toBeVisible()
})

test('Changes says that it waits for git', async ({ hearthside }) => {
  await hearthside.app.close()
  const bin = join(hearthside.home, 'bin')
  const go = join(bin, 'go')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nuntil [ -e '${go}' ]; do sleep 0.1; done\nexec /usr/bin/git "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  await hearthside.panel('Changes')
  await expect(panel(hearthside, 'Changes').getByRole('status')).toHaveText('Loading…')
  writeFileSync(go, '')
  await expect(panel(hearthside, 'Changes').getByRole('button', { name: 'Uncommitted' })).toBeVisible()
})

test('the message box stays where it is when the context bar comes', async ({ hearthside }) => {
  const top = async () => (await box(hearthside).boundingBox())?.y
  await expect(hearthside.page.getByRole('switch', { name: 'Ultracode' })).toBeVisible()
  const before = await top()
  await hearthside.send('hello')
  await expect(hearthside.page.getByRole('button', { name: 'Context and tokens' })).toBeVisible()
  await expect(box(hearthside)).toHaveValue('')
  expect(await top()).toBe(before)
})

test('the plan and a used-up plan are told once', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('work')
  const plan = page.getByText('2 of 3:')
  await expect(plan).toBeVisible()
  await expect(plan).toHaveCount(1)
  await expect(hearthside.transcript().getByText('2 of 3:')).toHaveCount(0)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(hearthside.transcript().getByText('2 of 3:')).toBeVisible()

  await hearthside.send('limit 3600')
  await expect(page.getByRole('region', { name: 'Plan limit' })).toBeVisible()
  await expect(hearthside.transcript()).not.toContainText('You’ve hit your session limit.')
})

test('go from panel to panel where the chat is hidden', async ({ hearthside }) => {
  const { page } = hearthside
  const icons = page.getByRole('toolbar', { name: 'Panels' })
  const icon = (name: string) => icons.getByRole('button', { name })
  const goThrough = async () => {
    await expect(box(hearthside)).toBeHidden()
    await icon('Files').click()
    await expect(panel(hearthside, 'Files')).toBeVisible()
    await expect(icon('Files')).toBeFocused()
    await icon('Pull request').click()
    await expect(panel(hearthside, 'Pull request')).toBeVisible()
    await icon('Pull request').click()
    await expect(box(hearthside)).toBeVisible()
  }
  await resize(hearthside, 640)
  await icon('Changes').click()
  await goThrough()

  await resize(hearthside, 1440)
  await icon('Changes').click()
  await expect(box(hearthside)).toBeVisible()
  await expect(icons).toHaveCount(1)
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await goThrough()
})
