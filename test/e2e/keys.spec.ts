import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { problemWith, shortcutsWith } from '../../src/shared/commands.ts'
import { expect, type Hearthside, test } from './harness.ts'

const openShortcuts = async ({ page }: Hearthside) => {
  await page.keyboard.press('Meta+,')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Shortcuts' }).click()
  await expect(page.getByLabel('Search shortcuts')).toBeVisible()
}
const main = ({ page }: Hearthside) => page.getByRole('main')
/** The button that has a command's keys, and changes them. */
const keysOf = (hearthside: Hearthside, title: string) =>
  main(hearthside).getByRole('button', { name: new RegExp(`^${title}: `) })
const change = async (hearthside: Hearthside, title: string, keys: string) => {
  await keysOf(hearthside, title).click()
  await expect(main(hearthside).getByRole('button', { name: `Press the keys for ${title}` })).toBeFocused()
  await hearthside.page.keyboard.press(keys)
}
/** What the application menu has, as the commands write it. */
const menuKeys = ({ app }: Hearthside) =>
  app.evaluate(({ Menu }) => {
    const all = (menu: Electron.Menu | null | undefined): ReadonlyArray<Electron.MenuItem> =>
      (menu?.items ?? []).flatMap((item) => [item, ...all(item.submenu)])
    return all(Menu.getApplicationMenu()).flatMap((item) => {
      // Not in Electron's types.
      const role = item as unknown as { getDefaultRoleAccelerator: () => string | undefined }
      const keys = item.accelerator ?? role.getDefaultRoleAccelerator()
      return keys ? [{ label: item.label, keys: `${keys}` }] : []
    })
  })

test('choose other shortcuts, and take them from other commands', async ({ hearthside }) => {
  const { page } = hearthside
  await openShortcuts(hearthside)
  const search = page.getByLabel('Search shortcuts')
  const alert = main(hearthside).getByRole('alert')

  await search.fill('scratch')
  await expect(main(hearthside).getByRole('listitem')).toHaveCount(1)
  await search.fill('⌘j')
  await expect(main(hearthside).getByRole('listitem')).toHaveText([/Show Terminal/])
  await search.fill('')

  await change(hearthside, 'Pin or unpin this chat', 'Meta+q')
  await expect(alert).toHaveText('macOS uses ⌘Q.')
  await change(hearthside, 'Pin or unpin this chat', 'Escape')
  await expect(alert).toBeHidden()
  await expect(keysOf(hearthside, 'Pin or unpin this chat')).toHaveText('Add')
  await change(hearthside, 'Pin or unpin this chat', 'Meta+/')
  await expect(alert).toContainText('The editor uses ⌘/: Toggle comment.')
  await change(hearthside, 'Pin or unpin this chat', 'Meta+j')
  await expect(alert).toContainText('⌘J is “Show Terminal”.')
  await alert.getByRole('button', { name: 'Use it here' }).click()
  await expect(keysOf(hearthside, 'Pin or unpin this chat')).toHaveText('⌘J')
  await expect(keysOf(hearthside, 'Pin or unpin this chat')).toBeFocused()
  await expect(keysOf(hearthside, 'Show Terminal')).toHaveText('Add')

  await change(hearthside, 'Show Changes', 'Meta+Shift+Y')
  await expect(keysOf(hearthside, 'Show Changes')).toHaveText('⌘⇧Y')
  await change(hearthside, 'Settings', 'Meta+Shift+S')
  await expect.poll(() => menuKeys(hearthside)).toContainEqual({ label: 'Settings…', keys: 'CmdOrCtrl+Shift+S' })
  await main(hearthside).getByRole('button', { name: 'Remove the keys of Overview' }).click()
  await expect(keysOf(hearthside, 'Overview')).toHaveText('Add')

  // At once, everywhere, and after a restart.
  await page.getByRole('navigation').getByRole('button', { name: 'Back' }).click()
  const check = async (page: Hearthside['page']) => {
    const panels = page.getByRole('toolbar', { name: 'Panels' })
    await expect(panels.getByRole('button', { name: 'Changes' })).toHaveAttribute('title', 'Changes ⌘⇧Y')
    await expect(panels.getByRole('button', { name: 'Terminal' })).toHaveAttribute('title', 'Terminal')
    await page.keyboard.press('Meta+Shift+Y')
    await expect(page.getByRole('complementary', { name: 'Changes' })).toBeVisible()
    await page.keyboard.press('Meta+Shift+Y')
    await expect(page.getByRole('complementary')).toBeHidden()
    await page.keyboard.press('Meta+Shift+?')
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(sheet).toContainText('Show Changes⌘⇧Y')
    await expect(sheet).toContainText('Pin or unpin this chat⌘J')
    await expect(sheet).not.toContainText('Show Terminal')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('show changes')
    await expect(page.getByRole('dialog').getByRole('option').first()).toHaveText('Show Changes⌘⇧Y')
    await page.keyboard.press('Escape')
  }
  await check(page)
  await page.keyboard.press('Meta+j')
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Unpin New chat' })).toBeVisible()
  await hearthside.restart()
  await expect.poll(() => menuKeys(hearthside)).toContainEqual({ label: 'Settings…', keys: 'CmdOrCtrl+Shift+S' })
  await check(hearthside.page)
})

test('begin with what was chosen last', async ({ hearthside }) => {
  const first = (page: typeof hearthside.page) => page.getByRole('dialog').getByRole('option').first()
  const { page } = hearthside
  await page.keyboard.press('Meta+k')
  await expect(first(page)).toContainText('Hide the sidebar')
  await page.keyboard.type('show changes')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('complementary', { name: 'Changes' })).toBeVisible()
  await hearthside.restart()
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await hearthside.page.keyboard.press('Meta+k')
  await expect(first(hearthside.page)).toContainText('Changes')
  await expect(hearthside.page.getByRole('option', { name: 'Changes' })).toHaveCount(1)
})

test('reset shortcuts, one or all', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+Shift+?')
  await page.getByRole('button', { name: 'Change shortcuts' }).click()
  await expect(page.getByLabel('Search shortcuts')).toBeVisible()
  const reset = (title: string) =>
    main(hearthside)
      .getByRole('button', { name: `Reset ${title}` })
      .click()

  await change(hearthside, 'Archive this chat', 'Meta+j')
  await main(hearthside).getByRole('button', { name: 'Use it here' }).click()
  await expect(keysOf(hearthside, 'Show Terminal')).toHaveText('Add')
  await reset('Show Terminal')
  await expect(main(hearthside).getByRole('alert')).toContainText('⌘J is “Archive this chat”.')
  await reset('Archive this chat')
  await expect(keysOf(hearthside, 'Archive this chat')).toHaveText('Add')
  await reset('Show Terminal')
  await expect(keysOf(hearthside, 'Show Terminal')).toHaveText('⌘J')

  await change(hearthside, 'Show Files', 'F7')
  await expect(keysOf(hearthside, 'Show Files')).toHaveText('F7')
  await page.getByRole('button', { name: 'Reset all' }).click()
  await expect(keysOf(hearthside, 'Show Files')).toHaveText('⌘⇧E')
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(keysOf(hearthside, 'Show Files')).toHaveText('F7')
})

test('Settings leaves the chat behind it alone', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hold the line')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await openShortcuts(hearthside)
  await change(hearthside, 'Archive this chat', 'Meta+Shift+Y')
  await expect(keysOf(hearthside, 'Archive this chat')).toHaveText('⌘⇧Y')
  await page.keyboard.press('Meta+Shift+Y')
  const palette = page.getByRole('dialog', { name: 'Commands' })
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('chat')
  await expect(palette.getByRole('option', { name: 'New scratch chat' })).toBeVisible()
  await expect(palette.getByRole('option', { name: /this chat/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('navigation').getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('archive this chat')
  await expect(palette.getByRole('option', { name: 'Archive this chat' })).toBeVisible()
})

test('⌘K shows what can be done only since it is open', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('branch', 'theirs')
  hearthside.git('branch', '--set-upstream-to=theirs')
  await hearthside.panel('Changes')
  await expect(page.getByRole('button', { name: 'Fetch', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Push', exact: true })).toBeDisabled()
  const palette = page.getByRole('dialog', { name: 'Commands' })
  await page.keyboard.press('Meta+k')
  // Push would be the first for this.
  await page.keyboard.type('pus')
  const options = palette.getByRole('option')
  const push = palette.getByRole('option', { name: 'Push', exact: true })
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await expect(push).toHaveCount(0)
  const marked = await options.first().innerText()
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'More')
  // Not only when something else draws it again.
  await expect(push).toBeVisible({ timeout: 10_000 })
  // Below what is there, or Enter would do something else than what was marked, until the next letter.
  await expect(options.first()).toHaveText(marked, { useInnerText: true })
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.type('h')
  await expect(options.first()).toHaveText('Push', { useInnerText: true })
})

test('no command gets what the menu has', async ({ hearthside }) => {
  const SIGNS: Record<string, string> = { Cmd: '⌘', Command: '⌘', CmdOrCtrl: '⌘', CommandOrControl: '⌘' }
  const MORE: Record<string, string> = { Control: '⌃', Ctrl: '⌃', Shift: '⇧', Alt: '⌥', Option: '⌥', Plus: '⇧+' }
  const written = (keys: string) => {
    const signs = keys.split('+').map((part) => SIGNS[part] ?? MORE[part] ?? part.toUpperCase())
    const text = signs.join('')
    return [...'⌃⌘⇧⌥'].filter((sign) => text.includes(sign)).join('') + text.replace(/[⌃⌘⇧⌥]/g, '')
  }
  const inMenu = (await menuKeys(hearthside)).filter(({ label }) => label !== 'Settings…')
  expect(inMenu.length).toBeGreaterThan(10)
  const free = inMenu.filter(({ keys }) => problemWith('pin', written(keys), shortcutsWith({}))?._tag === undefined)
  expect(free).toEqual([])
})

test('go through the window without a mouse', async ({ hearthside }) => {
  const { page } = hearthside
  for (const name of ['a', 'b', 'c']) hearthside.write(`${name}.ts`, 'export {}\n')
  const focused = page.locator(':focus')
  const message = page.getByLabel('Message', { exact: true })
  const changes = page.getByRole('complementary', { name: 'Changes' })
  const file = (name: string) => changes.getByRole('button', { name: `? ${name}.ts` })
  await page.keyboard.press('Meta+Shift+g')
  await expect(file('c')).toBeVisible()
  await expect(message).toBeFocused()

  // Sidebar, chat, panel, and round.
  await page.keyboard.press('F6')
  await expect(file('a')).toBeFocused()
  await page.keyboard.press('F6')
  await expect(page.getByRole('navigation').locator(':focus')).toHaveText('New chat')
  await page.keyboard.press('F6')
  await expect(message).toBeFocused()
  await page.keyboard.press('Shift+F6')
  await expect(page.getByRole('navigation').locator(':focus')).toHaveText('New chat')

  // Rows with the arrows, and what is in a row.
  await page.keyboard.press('ArrowUp')
  await expect(focused).toHaveText('shop')
  await page.keyboard.press('ArrowRight')
  await expect(focused).toHaveAccessibleName('New chat in shop')
  await page.keyboard.press('Home')
  await expect(focused).toHaveText('Overview')
  await page.keyboard.press('End')
  await expect(focused).toHaveAccessibleName(/New chat$/)

  // A row that goes away leaves the next one.
  await page.keyboard.press('Shift+F6')
  await expect(file('a')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(file('b')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(focused).toHaveAccessibleName('Stage b.ts')
  await page.keyboard.press('Enter')
  await expect(changes.getByRole('button', { name: 'Unstage b.ts' })).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(changes.locator(':focus')).toHaveAccessibleName(/\.ts/)

  // Nor does a commit.
  await changes.getByLabel('Commit message').fill('More')
  await page.keyboard.press('Meta+Enter')
  await expect(changes.getByLabel('Commit message')).toHaveValue('')
  await expect(changes.getByLabel('Commit message')).toBeFocused()

  // What is closed gives the focus back.
  await page.keyboard.press('Meta+Shift+g')
  await expect(changes).toBeHidden()
  await expect(message).toBeFocused()
  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.press('Meta+j')
  await expect(message).toBeFocused()
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('navigation', { name: 'Settings' }).locator(':focus')).toHaveText('OpenAI')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Anthropic' })).toBeVisible()
  await page.keyboard.press('Meta+[')
  await expect(message).toBeFocused()
})

test('open the menu of a file and make a new one with the keyboard', async ({ hearthside }) => {
  const { app, page } = hearthside
  await page.keyboard.press('Meta+Shift+e')
  const tree = page.getByRole('tree', { name: 'Files' })
  await expect(tree.getByRole('treeitem')).toHaveCount(1)
  await page.keyboard.press('F6')
  await expect(tree).toBeFocused()
  await app.evaluate(({ Menu }) => {
    Menu.prototype.popup = function (options) {
      Object.assign(globalThis, { at: [options?.x, options?.y] })
      this.items.find((item) => item.label === 'New File')?.click()
      options?.callback?.()
    }
  })
  await page.keyboard.press('Control+Enter')
  await expect(page.getByLabel('New name')).toBeFocused()
  const row = await tree.getByRole('treeitem').boundingBox()
  const [x, y] = await app.evaluate(() => (globalThis as unknown as { at: [number, number] }).at)
  expect(x).toBeGreaterThanOrEqual(Math.floor(row?.x ?? 0))
  expect(y).toBeGreaterThanOrEqual(row?.y ?? 0)
  await page.keyboard.type('new.ts')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: 'new.ts' })).toBeVisible()

  // Back in the editor after a look at the sidebar.
  const editor = page.getByRole('complementary', { name: 'Files' }).locator('.cm-content')
  await expect(editor).toBeFocused()
  await page.keyboard.press('F6')
  await expect(editor).not.toBeFocused()
  await page.keyboard.press('Shift+F6')
  await expect(editor).toBeFocused()
  await page.keyboard.press('Meta+Alt+w')
  await expect(tree).toBeFocused()
})

test('every control has a name for screen readers', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('a.ts', 'export {}\n')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const CONTROL =
    /- (?:button|link|textbox|searchbox|checkbox|radio|combobox|switch|tab|img|dialog|treeitem|option|meter)(?:$|:| \[)/
  const nameless = async () =>
    (await page.locator('body').ariaSnapshot()).split('\n').filter((line) => CONTROL.test(line))
  const check = async (where: string) => expect(await nameless(), where).toEqual([])

  await check('chat')
  for (const panel of ['Changes', 'Files', 'Pull request']) {
    await hearthside.panel(panel)
    await expect(page.getByRole('complementary', { name: panel })).toBeVisible()
    await check(panel)
  }
  await hearthside.panel('Terminal')
  await expect(page.getByRole('tab')).toBeVisible()
  await check('terminal')
  for (const [keys, name] of [
    ['Meta+k', 'Commands and chats'],
    ['Meta+Shift+?', 'Keyboard shortcuts'],
    ['Meta+Shift+n', 'Start from a ticket'],
  ] as const) {
    await page.getByLabel('Message', { exact: true }).focus()
    await page.keyboard.press(keys)
    await expect(page.getByRole('dialog', { name })).toBeVisible()
    await check(name)
    await page.keyboard.press('Escape')
  }
  await page.getByRole('navigation').getByRole('button', { name: 'shop', exact: true }).click()
  await expect(page.getByLabel('Setup command')).toBeVisible()
  await check('project')
  await page.keyboard.press('Meta+Shift+d')
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  await check('overview')
  await page.keyboard.press('Meta+,')
  const sections = page.getByRole('navigation', { name: 'Settings' }).locator('[aria-current]')
  for (const section of await sections.all()) {
    await section.click()
    await check(`settings: ${await section.textContent()}`)
  }
})

/** Only a second `down` without an `up` is a repeat. */
const holdEnter = async ({ page }: Hearthside) => {
  for (let held = 0; held < 4; held++) {
    await page.keyboard.down('Enter')
    await page.waitForTimeout(150)
  }
}

test('a held Enter runs nothing in what it opened', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('package.json', '{"scripts":{"deploy":"touch ran-it","build":"true"}}')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('run a project')
  await holdEnter(hearthside)
  const dialog = page.getByRole('dialog', { name: 'Project commands' })
  await expect(dialog.getByRole('option')).toHaveCount(2)
  // Now that there is something to run.
  await page.keyboard.down('Enter')
  await page.waitForTimeout(300)
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('tab')).toHaveCount(0)
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  // On a busy Mac npm alone takes seconds to start.
  await expect(page.getByRole('tab', { name: 'Succeeded deploy' })).toBeVisible({ timeout: 60_000 })
  expect(existsSync(join(hearthside.project, 'ran-it'))).toBe(true)
})

test('a held Enter writes nothing into the file it opened', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/app.ts', 'const one = 1\n')
  hearthside.write('other.ts', 'const two = 2\n')
  const files = page.getByRole('complementary', { name: 'Files' })
  const lines = files.locator('.cm-content .cm-line')
  await page.keyboard.press('Meta+p')
  await page.keyboard.type('app.ts')
  await expect(page.getByRole('dialog', { name: 'Open file' }).getByRole('option')).toHaveCount(1)
  await holdEnter(hearthside)
  await page.keyboard.up('Enter')
  await expect(files.locator('.cm-content')).toBeFocused()
  await expect(lines).toHaveText(['const one = 1', ''])
  // Pressed there, it goes on.
  await holdEnter(hearthside)
  await page.keyboard.up('Enter')
  await expect(lines).toHaveCount(6)
  for (let undone = 0; undone < 4; undone++) await page.keyboard.press('Meta+z')
  await files.getByRole('button', { name: 'Fill the window' }).click()
  await files.getByRole('tree').focus()
  await page.keyboard.press('o')
  await holdEnter(hearthside)
  await page.keyboard.up('Enter')
  await expect(lines).toHaveText(['const two = 2', ''])
  expect(readFileSync(join(hearthside.project, 'other.ts'), 'utf8')).toBe('const two = 2\n')
})

test('a held Enter sends a form once', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Shared context' }).click()
  await page.getByRole('button', { name: 'Add server' }).click()
  await page.getByLabel('Command or address').fill('npx -y some-server')
  await page.getByLabel('Name', { exact: true }).fill('github')
  for (let held = 0; held < 4; held++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(page.getByRole('region', { name: 'MCP servers' })).toContainText('github')
  await page.waitForTimeout(500)
  await expect(page.getByRole('alert')).toBeHidden()
})
