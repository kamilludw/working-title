import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { contrastOf, expect, type Hearthside, test } from './harness.ts'

const panel = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Files' })
const item = (hearthside: Hearthside, name: string) => panel(hearthside).getByRole('treeitem', { name, exact: true })
const tab = (hearthside: Hearthside, name: string | RegExp) => panel(hearthside).getByRole('tab', { name })
const editor = (hearthside: Hearthside) => panel(hearthside).locator('.cm-content')
const read = (hearthside: Hearthside, path: string) => readFileSync(join(hearthside.project, path), 'utf8')
/** With room for the tree next to the file. */
const openWide = async (hearthside: Hearthside) => {
  await hearthside.panel('Files')
  await panel(hearthside).getByRole('button', { name: 'Fill the window' }).click()
}
/** The menu is the system's own, so choose from it in the main process. */
const choose = async (hearthside: Hearthside, name: string, label: string) => {
  await hearthside.app.evaluate(({ Menu }, label) => {
    Menu.prototype.popup = function (options) {
      this.items.find((item) => item.label === label)?.click()
      options?.callback?.()
    }
  }, label)
  await item(hearthside, name).click({ button: 'right' })
}

test('browse, edit and save, next to an agent that changes the same files', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/app.ts', 'const one = 1\r\nexport const two = 2')
  hearthside.write('dist/app.js', '1')
  hearthside.write('.gitignore', 'dist\n')
  chmodSync(join(hearthside.project, 'src/app.ts'), 0o755)
  await openWide(hearthside)
  await expect(panel(hearthside).getByRole('treeitem')).toHaveText(['dist', 'src', '.gitignore', 'README.md'])

  // By keyboard, down to the file.
  await panel(hearthside).getByRole('tree').focus()
  await page.keyboard.press('s')
  await page.keyboard.press('ArrowRight')
  await expect(item(hearthside, 'app.ts')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(editor(hearthside)).toBeFocused()
  await expect(editor(hearthside)).toHaveText(/const one = 1.*export const two = 2/s)
  // Highlighted, so the language was loaded.
  await expect(
    editor(hearthside)
      .locator('span', { hasText: /^const$/ })
      .first(),
  ).toBeVisible()

  await page.keyboard.type('// mine\n')
  await expect(tab(hearthside, 'app.ts, not saved')).toBeVisible()
  await page.keyboard.press('Meta+s')
  await expect(tab(hearthside, /^app\.ts$/)).toBeVisible()
  expect(read(hearthside, 'src/app.ts')).toBe('// mine\r\nconst one = 1\r\nexport const two = 2')
  expect(statSync(join(hearthside.project, 'src/app.ts')).mode & 0o777).toBe(0o755)

  // Untouched: the agent's version is just there, and so are its new files.
  hearthside.write('src/app.ts', 'agent 1\n')
  hearthside.write('src/new.ts', '')
  await expect(editor(hearthside)).toHaveText('agent 1')
  await expect(item(hearthside, 'new.ts')).toBeVisible()

  // With unsaved text, the user decides.
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('my ')
  hearthside.write('src/app.ts', 'agent 2\n')
  const asks = panel(hearthside).getByRole('alert')
  await expect(asks).toContainText('Changed on disk')
  await page.keyboard.press('Meta+s')
  await expect(asks).toBeVisible()
  expect(read(hearthside, 'src/app.ts')).toBe('agent 2\n')
  await asks.getByRole('button', { name: 'Reload' }).click()
  await expect(editor(hearthside)).toHaveText('agent 2')
  await expect(asks).toBeHidden()

  await editor(hearthside).press('Meta+ArrowUp')
  await page.keyboard.type('still my ')
  hearthside.write('src/app.ts', 'agent 3\n')
  await asks.getByRole('button', { name: 'Keep mine' }).click()
  await page.keyboard.press('Meta+s')
  await expect.poll(() => read(hearthside, 'src/app.ts')).toBe('still my agent 2\n')
  await expect(asks).toBeHidden()
})

test('unsaved text and an agent’s change become one, or can be compared', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('both.ts', 'top\n2\n3\n4\n5\n6\nbottom\n')
  await openWide(hearthside)
  await item(hearthside, 'both.ts').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('MINE ')
  hearthside.write('both.ts', 'top\n2\n3\n4\n5\n6\nbottom AGENT\n')
  await expect(editor(hearthside)).toContainText('bottom AGENT')
  await expect(editor(hearthside)).toContainText('MINE top')
  await expect(tab(hearthside, 'both.ts, not saved')).toBeVisible()
  const asks = panel(hearthside).getByRole('alert')
  await expect(asks).toBeHidden()

  // Undone, it asks.
  await page.keyboard.press('Meta+z')
  await expect(asks).toContainText('Changed on disk')
  await expect(editor(hearthside)).not.toContainText('AGENT')
  await page.keyboard.press('Meta+Shift+z')
  await expect(asks).toBeHidden()
  await page.keyboard.press('Meta+s')
  await expect.poll(() => read(hearthside, 'both.ts')).toBe('MINE top\n2\n3\n4\n5\n6\nbottom AGENT\n')

  await page.keyboard.type('my ')
  hearthside.write('both.ts', 'agent’s top\n2\n')
  await asks.getByRole('button', { name: 'Compare' }).click()
  await expect(panel(hearthside)).toContainText('− On disk')
  await expect(panel(hearthside)).toContainText('agent’s top')
  await expect(panel(hearthside)).toContainText('MINE my top')
  await page.keyboard.press('Escape')
  await expect(editor(hearthside)).toContainText('MINE my top')
  await asks.getByRole('button', { name: 'Reload' }).click()

  // In two halves both have it, and undo works from either.
  await editor(hearthside).focus()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('mine ')
  await page.keyboard.press('Meta+\\')
  await expect(editor(hearthside)).toHaveCount(2)
  hearthside.write('both.ts', 'agent’s top\n2\nend\n')
  for (const half of [0, 1]) await expect(editor(hearthside).nth(half)).toHaveText(/mine agent’s top.*end/s)
  await page.keyboard.press('Meta+z')
  for (const half of [0, 1]) await expect(editor(hearthside).nth(half)).not.toContainText('end')
  await expect(asks).toHaveCount(2)
})

test('a file that is no text any more says so next to unsaved text', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('notes.txt', 'one\n')
  await openWide(hearthside)
  await item(hearthside, 'notes.txt').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('my ')
  writeFileSync(join(hearthside.project, 'notes.txt'), Buffer.from('caf\u00e9\n', 'latin1'))
  const asks = panel(hearthside).getByRole('alert')
  await expect(asks).toContainText('Changed on disk: Not UTF-8, so only to read.')
  await expect(asks.getByRole('button')).toHaveText(['Discard mine'])
  // Taken back, it still isn't what the disk has.
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace')
  await expect(asks).toBeVisible()
  await asks.getByRole('button', { name: 'Discard mine' }).click()
  await expect(editor(hearthside)).toHaveText('caf\u00e9')
  await expect(asks).toBeHidden()
})

test('unsaved text survives other chats, panels and a restart, and closing asks', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Files')
  await item(hearthside, 'README.md').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('Draft ')
  // Next to the chat there is only room for one of the two.
  await expect(item(hearthside, 'README.md')).toBeHidden()
  await panel(hearthside).getByRole('button', { name: 'All files' }).click()
  await expect(editor(hearthside)).toBeHidden()
  await item(hearthside, 'README.md').click()
  await hearthside.panel('Changes')
  await hearthside.panel('Files')
  await expect(editor(hearthside)).toHaveText('Draft # Shop')
  await page.keyboard.press('Meta+n')
  await expect(editor(hearthside)).toHaveText('Draft # Shop')
  await expect(tab(hearthside, 'README.md, not saved')).toBeVisible()
  await page.waitForTimeout(400)

  await hearthside.restart()
  await expect(tab(hearthside, 'README.md, not saved')).toBeVisible()
  await expect(editor(hearthside)).toHaveText('Draft # Shop')
  expect(read(hearthside, 'README.md')).toBe('# Shop\n')
  await expect(panel(hearthside).getByRole('alert')).toBeHidden()

  // It only asks again about what the first answer left as it was.
  for (let i = 0; i < 2; i++) {
    await hearthside.answer(1)
    await hearthside.page.keyboard.press('Meta+Alt+w')
    await hearthside.asked()
  }
  await expect(tab(hearthside, 'README.md, not saved')).toBeVisible()
  expect(read(hearthside, 'README.md')).toBe('# Shop\n')
  await hearthside.answer(0)
  await hearthside.page.keyboard.press('Meta+Alt+w')
  await expect(tab(hearthside, /README/)).toBeHidden()
  expect(read(hearthside, 'README.md')).toBe('Draft # Shop\n')
})

test('what was typed right before the page loads again is there, until it is saved', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('notes.txt', 'one\n')
  await openWide(hearthside)
  await item(hearthside, 'notes.txt').click()
  await expect(editor(hearthside)).toBeFocused()
  // At once, or it is kept already by the time.
  await page.keyboard.type('my ')
  await page.reload()
  await expect(tab(hearthside, 'notes.txt, not saved')).toBeVisible()
  await expect(editor(hearthside)).toHaveText('my one')

  await editor(hearthside).press('Meta+s')
  await expect(tab(hearthside, 'notes.txt, not saved')).toBeHidden()
  expect(read(hearthside, 'notes.txt')).toBe('my one\n')
  hearthside.write('notes.txt', 'theirs\n')
  await page.reload()
  await expect(editor(hearthside)).toHaveText('theirs')
  await expect(tab(hearthside, 'notes.txt, not saved')).toBeHidden()
})

test('what is typed while a closing file is saved keeps it open', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('notes.txt', 'one\n')
  await openWide(hearthside)
  await item(hearthside, 'notes.txt').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('my ')
  await hearthside.answer(0)
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+Alt+w')
    await hearthside.asked()
    await page.keyboard.type('own ')
  })
  await expect.poll(() => read(hearthside, 'notes.txt')).toBe('my one\n')
  await expect(tab(hearthside, 'notes.txt, not saved')).toBeVisible()
  await expect(editor(hearthside)).toHaveText('my own one')
})

test('Enter in ⌘P before the files are listed', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('stock.ts', 'export const quantity = 1\n')
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+p')
    await page.keyboard.type('stoc')
    await expect(page.getByRole('dialog', { name: 'Open file' })).toContainText('Loading files…')
    await page.keyboard.press('Enter')
  })
  await expect(tab(hearthside, 'stock.ts')).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Open file' })).toBeHidden()
})

test('create, rename, copy the path of and trash files from the menu', async ({ hearthside }) => {
  const { app, page } = hearthside
  hearthside.write('src/app.ts', 'x\n')
  // Not into the Trash of whoever runs the tests.
  await app.evaluate(({ shell }) => {
    const seen = globalThis as unknown as { trashed: Array<string>; shown: Array<string> }
    seen.trashed = []
    seen.shown = []
    shell.showItemInFolder = (path) => void seen.shown.push(path)
    shell.trashItem = async (path) => {
      seen.trashed.push(path)
      process.getBuiltinModule('node:fs').rmSync(path, { recursive: true })
    }
  })
  await openWide(hearthside)
  await choose(hearthside, 'src', 'New File')
  const field = page.getByRole('textbox', { name: 'New name' })
  await expect(field).toBeFocused()
  await page.keyboard.type('deep/new.ts')
  await page.keyboard.press('Enter')
  await expect(tab(hearthside, 'new.ts')).toBeVisible()
  await expect(item(hearthside, 'new.ts')).toBeVisible()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('hello')

  await choose(hearthside, 'src', 'Rename')
  await expect(field).toHaveValue('src')
  await page.keyboard.type('lib')
  await page.keyboard.press('Enter')
  await expect(item(hearthside, 'lib')).toBeVisible()
  // The unsaved text came along.
  await expect(tab(hearthside, 'new.ts, not saved')).toHaveAttribute('title', 'lib/deep/new.ts')
  await expect(editor(hearthside)).toHaveText('hello')
  await page.keyboard.press('Meta+s')
  await expect.poll(() => read(hearthside, 'lib/deep/new.ts')).toBe('hello')

  await choose(hearthside, 'new.ts', 'Copy Relative Path')
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('lib/deep/new.ts')
  await choose(hearthside, 'new.ts', 'Reveal in Finder')
  await choose(hearthside, 'README.md', 'New File')
  await expect(field).toBeFocused()
  await page.keyboard.type('../out.txt')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('outside this folder')

  await choose(hearthside, 'new.ts', 'Move to Trash')
  await expect(tab(hearthside, 'new.ts')).toBeHidden()
  await expect(item(hearthside, 'new.ts')).toBeHidden()
  expect(existsSync(join(hearthside.project, 'lib/deep/new.ts'))).toBe(false)
  const { shown, trashed } = await app.evaluate(() => {
    const { shown, trashed } = globalThis as unknown as { trashed: Array<string>; shown: Array<string> }
    return { shown, trashed }
  })
  expect(trashed).toEqual([join(hearthside.project, 'lib/deep/new.ts')])
  expect(shown).toEqual([join(hearthside.project, 'lib/deep/new.ts')])

  // Trashing an open folder marks what comes after everything in it.
  await item(hearthside, 'lib').click()
  await item(hearthside, 'lib').click()
  await page.keyboard.press('Meta+Backspace')
  await expect(item(hearthside, 'lib')).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(tab(hearthside, 'README.md')).toBeVisible()

  // The agent deletes a file with unsaved text: nothing may take its place.
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('mine ')
  hearthside.write('other.md', 'other\n')
  rmSync(join(hearthside.project, 'README.md'))
  await choose(hearthside, 'other.md', 'Rename')
  await expect(field).toBeFocused()
  await page.keyboard.press('Meta+a')
  await page.keyboard.type('README.md')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert').filter({ hasText: 'still open with unsaved text' })).toBeVisible()
  await expect(editor(hearthside)).toHaveText('mine # Shop')
})

test('find files by name, by text and from what the agent says', async ({ hearthside }) => {
  const { page } = hearthside
  const lines = Array.from({ length: 200 }, (_, n) => `export const price${n + 1} = ${n + 1}`)
  hearthside.write('src/prices.ts', `${lines.join('\n')}\n`)
  hearthside.write('docs/guide.md', '# Guide\n\nSee [prices](../src/prices.ts).\n')
  hearthside.write(
    'logo.svg',
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle r="20" cx="20" cy="20"/></svg>',
  )
  writeFileSync(
    join(hearthside.project, 'dot.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
  )

  await openWide(hearthside)
  await page.keyboard.press('Meta+p')
  await page.keyboard.type('prices:150')
  await expect(page.getByRole('dialog').getByRole('option', { selected: true })).toContainText('prices.ts')
  await page.keyboard.press('Enter')
  await expect(editor(hearthside)).toBeFocused()
  await expect(panel(hearthside).locator('.cm-activeLine')).toHaveText('export const price150 = 150')
  await expect(panel(hearthside).locator('.cm-activeLine')).toBeInViewport()
  await expect(item(hearthside, 'prices.ts')).toBeVisible()
  await page.keyboard.press('Control+g')
  await page.keyboard.type('20')
  await page.keyboard.press('Enter')
  await expect(panel(hearthside).locator('.cm-activeLine')).toHaveText('export const price20 = 20')

  await page.keyboard.press('Meta+Shift+f')
  const search = page.getByRole('textbox', { name: 'Search in files' })
  await expect(search).toBeFocused()
  await page.keyboard.type('PRICE19')
  await expect(panel(hearthside).getByRole('status')).toHaveText('11 lines in 1 file')
  await expect(panel(hearthside).locator('mark').first()).toHaveText('price19')
  await panel(hearthside).getByRole('button', { name: 'Whole word' }).click()
  await expect(panel(hearthside).getByRole('status')).toHaveText('1 line in 1 file')
  await panel(hearthside).getByRole('button', { name: 'Match case' }).click()
  await expect(panel(hearthside).getByRole('status')).toHaveText('Nothing found.')
  await panel(hearthside).getByRole('button', { name: 'Regular expression' }).click()
  await search.fill('price(19')
  await expect(panel(hearthside).getByRole('alert')).toContainText('parenthesis')
  await search.fill('price19\\d')
  await expect(panel(hearthside).getByRole('status')).toHaveText('10 lines in 1 file')
  await search.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(panel(hearthside).locator('.cm-activeLine')).toHaveText('export const price191 = 191')
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.press('Escape')
  await expect(panel(hearthside).getByRole('tree')).toBeVisible()

  await item(hearthside, 'dot.png').click()
  await expect(panel(hearthside).getByRole('img', { name: 'dot.png' })).toHaveJSProperty('naturalWidth', 1)
  await item(hearthside, 'logo.svg').click()
  await panel(hearthside).getByRole('button', { name: 'Preview' }).click()
  await expect(panel(hearthside).getByRole('img', { name: 'logo.svg' })).toHaveJSProperty('naturalWidth', 40)

  // The panel hides the chat now.
  await page.keyboard.press('Meta+Shift+e')
  await hearthside.send('look at `guide.md` and `src/prices.ts:7`, not `a.map()`')
  await hearthside.transcript().getByRole('button', { name: 'src/prices.ts:7' }).last().click()
  await expect(panel(hearthside).locator('.cm-activeLine')).toHaveText('export const price7 = 7')
  await page.keyboard.press('Meta+Shift+e')
  await expect(hearthside.transcript().getByRole('button', { name: 'a.map()' })).toHaveCount(0)
  // A name in a link is not another link.
  await hearthside.send('[`a.ts`](https://example.com/a.ts) and [`b.ts`](src/b.ts)')
  await expect(hearthside.transcript().getByRole('button', { name: 'b.ts' }).last()).toBeVisible()
  await expect(hearthside.transcript().locator('a button, button button')).toHaveCount(0)
  await hearthside.transcript().getByRole('button', { name: 'guide.md' }).last().click()
  await expect(tab(hearthside, 'guide.md')).toHaveAttribute('aria-selected', 'true')
  await panel(hearthside).getByRole('button', { name: 'Preview' }).click()
  await expect(panel(hearthside).getByRole('heading', { name: 'Guide' })).toBeVisible()
  await panel(hearthside).getByRole('button', { name: 'prices', exact: true }).click()
  await expect(tab(hearthside, 'prices.ts')).toHaveAttribute('aria-selected', 'true')
  // ⌘F is the editor's own, next to the search in all files.
  await editor(hearthside).press('Meta+f')
  await page.keyboard.type('price19')
  await expect(panel(hearthside).locator('.cm-searchMatch').first()).toHaveText('price19')
})

test('what the search finds can be read, in the editor and in the chat', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('a.ts', "// the total\nconst total = 'total'\nreturn total(1)\n")
  await hearthside.send('say > the total\n\n`total`')
  await hearthside.panel('Files')
  await item(hearthside, 'a.ts').click()
  await editor(hearthside).press('Meta+f')
  await page.keyboard.type('total')
  const matches = panel(hearthside).locator('.cm-searchMatch')
  await expect(matches).toHaveCount(4)
  await expect(matches.locator('span')).toHaveCount(3)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    // Each is the current one in its turn. Most have their colour from what is in them.
    for (const at of [1, 2, 3, 4]) {
      await page.keyboard.press('Enter')
      await expect(panel(hearthside)).toContainText(`${at} of 4`)
      for (const match of await panel(hearthside).locator('.cm-searchMatch:not(:has(*)), .cm-searchMatch *').all())
        expect.soft(await contrastOf(match), `${colorScheme} ${at}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const text of [hearthside.transcript().locator('blockquote'), hearthside.transcript().locator('code').last()])
      for (const highlight of ['find', 'find-now'])
        expect.soft(await contrastOf(text, highlight), `${colorScheme} ${highlight}`).toBeGreaterThanOrEqual(4.5)
  }
})

test('results of a search stay right while files change, and are selected', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('cart.ts', 'one\ntwo\nlet cost = 1\ncost + cost\n')
  await openWide(hearthside)
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.type('cost')
  const results = panel(hearthside).getByRole('region', { name: 'cart.ts' }).getByRole('button')
  await expect(results).toHaveText(['3let cost = 1', '4cost + cost'])
  await results.first().click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('price')
  await expect(editor(hearthside)).toContainText('let price = 1')
  await page.keyboard.press('Meta+z')
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('new\nnew\n')
  // Not saved yet, so the list can't know.
  await results.last().click()
  await expect(panel(hearthside).locator('.cm-activeLine')).toHaveText('cost + cost')
  await page.keyboard.press('Meta+s')
  await expect(results).toHaveText(['5let cost = 1', '6cost + cost'])
  hearthside.write('other.ts', 'cost\n')
  await expect(panel(hearthside).getByRole('status')).toHaveText('3 lines in 2 files')
})

test('search in one folder, also one that git ignores', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('.gitignore', 'node_modules\n')
  hearthside.write('src/a.ts', 'price\n')
  hearthside.write('other/b.ts', 'price\n')
  hearthside.write('node_modules/zod.ts', 'price\n')
  await openWide(hearthside)
  await choose(hearthside, 'src', 'Search in This Folder')
  const search = page.getByRole('textbox', { name: 'Search in files' })
  const status = panel(hearthside).getByRole('status')
  await expect(search).toBeFocused()
  await page.keyboard.type('price')
  await expect(status).toHaveText('1 line in 1 file')
  await expect(panel(hearthside).getByRole('region', { name: 'src/a.ts' })).toBeVisible()
  // As a build does.
  rmSync(join(hearthside.project, 'src'), { recursive: true })
  await expect(panel(hearthside).getByRole('alert')).toHaveText('src is not there any more.')
  hearthside.write('src/a.ts', 'price\n')
  await expect(status).toHaveText('1 line in 1 file')
  await panel(hearthside).getByRole('button', { name: 'Search everywhere' }).click()
  await expect(status).toHaveText('2 lines in 2 files')

  await search.press('Escape')
  await choose(hearthside, 'node_modules', 'Search in This Folder')
  await expect(search).toBeFocused()
  await page.keyboard.type('price')
  await expect(panel(hearthside).getByRole('region', { name: 'node_modules/zod.ts' })).toBeVisible()
  await expect(panel(hearthside).getByRole('button', { name: 'Replace' })).toBeHidden()
  // Replacing goes back to the files that are yours.
  await page.keyboard.press('Meta+Shift+h')
  await expect(status).toHaveText('2 in 2 files')

  // Unsaved text elsewhere is none of a folder's.
  await search.press('Escape')
  await item(hearthside, 'other').click()
  await item(hearthside, 'b.ts').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.type('price ')
  await choose(hearthside, 'src', 'Search in This Folder')
  await expect(search).toBeFocused()
  await page.keyboard.type('price')
  await expect(panel(hearthside).getByRole('button', { name: 'Replace 1' })).toBeVisible()
  await expect(status).toHaveText('1 in 1 file')
  await search.press('Escape')

  // In the narrow list next to a file, what is typed can still be read.
  const long = 'a-folder-with-a-name-that-is-longer-than-the-list-is-wide'
  hearthside.write(`${long}/c.ts`, 'price\n')
  await choose(hearthside, long, 'Search in This Folder')
  await expect(search).toBeFocused()
  await page.keyboard.type('price')
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(900, 700))
  await expect.poll(async () => (await search.boundingBox())?.width).toBeGreaterThan(60)
  // Out of the box, it would be under the file.
  await panel(hearthside).getByRole('button', { name: 'Search everywhere' }).click()
  await expect(status).toHaveText('4 in 3 files')
})

test('back and forward through the places that were jumped to', async ({ hearthside }) => {
  const { page } = hearthside
  const lines = Array.from({ length: 100 }, (_, n) => `const a${n + 1} = 0`)
  hearthside.write('a.ts', `${lines.join('\n')}\n`)
  hearthside.write('b.ts', 'const b1 = 0\nconst b2 = 0\n')
  await openWide(hearthside)
  const jump = async (to: string) => {
    await page.keyboard.press('Meta+p')
    await page.keyboard.type(to)
    await expect(page.getByRole('dialog').getByRole('option', { selected: true })).toContainText(to.split(':')[0] ?? '')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
  }
  const line = panel(hearthside).locator('.cm-activeLine')
  await jump('a.ts:50')
  await expect(line).toHaveText('const a50 = 0')
  // Where the cursor went meanwhile is what counts.
  await page.keyboard.press('ArrowDown')
  await jump('b.ts:2')
  await expect(line).toHaveText('const b2 = 0')
  await jump('a.ts:3')
  await expect(line).toHaveText('const a3 = 0')
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('new\n')
  await page.keyboard.press('Control+-')
  await expect(line).toHaveText('const b2 = 0')
  await page.keyboard.press('Control+-')
  await expect(line).toHaveText('const a51 = 0')
  await expect(line).toBeInViewport()
  await page.keyboard.press('Control+-')
  await expect(line).toHaveText('const a51 = 0')
  await page.keyboard.press('Control+Shift+_')
  await expect(line).toHaveText('const b2 = 0')
  await page.keyboard.press('Control+Shift+_')
  await expect(line).toHaveText('const a1 = 0')
  await expect(editor(hearthside)).toBeFocused()
  // A shell has these keys for itself.
  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.press('Control+-')
  await expect(tab(hearthside, /a\.ts/)).toHaveAttribute('aria-selected', 'true')
})

test('find and replace in the editor, with the switches of the search in files', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/cats.ts', 'cat Cat concat\ncat\n')
  await hearthside.panel('Files')
  await panel(hearthside).getByRole('treeitem', { name: 'src' }).click()
  await panel(hearthside).getByRole('treeitem', { name: 'cats.ts' }).click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.press('Meta+f')
  const field = page.getByRole('textbox', { name: 'Find in file' })
  const bar = panel(hearthside).getByRole('search').filter({ has: field })
  const status = bar.getByRole('status')
  await expect(field).toBeFocused()
  await page.keyboard.type('cat')
  await expect(status).toHaveText('4 found')
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('1 of 4')
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('2 of 4')
  await page.keyboard.press('Shift+Enter')
  await expect(status).toHaveText('1 of 4')
  await bar.getByRole('button', { name: 'Match case' }).click()
  await expect(bar.getByRole('button', { name: 'Match case' })).toHaveAttribute('aria-pressed', 'true')
  await expect(status).toHaveText('1 of 3')
  await bar.getByRole('button', { name: 'Whole word' }).click()
  await expect(status).toHaveText('1 of 2')

  const replacement = bar.getByRole('textbox', { name: 'Replace with' })
  await expect(replacement).toBeHidden()
  await bar.getByRole('button', { name: 'Replace', exact: true }).click()
  await expect(replacement).toBeFocused()
  await page.keyboard.type('dog')
  await page.keyboard.press('Enter')
  await expect(editor(hearthside)).toContainText('dog Cat concat')
  await expect(status).toHaveText('1 of 1')
  await bar.getByRole('button', { name: 'Match case' }).click()
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await expect(editor(hearthside)).toHaveText('dog dog concatdog')
  await expect(status).toHaveText('None')

  // The selected match becomes what to find, and the replacement stays.
  await bar.getByRole('button', { name: 'Whole word' }).click()
  await field.fill('dog')
  await field.press('Enter')
  await expect(status).toHaveText(/ of 3$/)
  await replacement.fill('hen')
  await page.keyboard.press('Meta+f')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('dog')
  await expect(replacement).toHaveValue('hen')
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await expect(editor(hearthside)).toHaveText('hen hen concathen')
  // Never instead of a pattern, which it only matches.
  await bar.getByRole('button', { name: 'Regular expression' }).click()
  await field.fill('h.n')
  await field.press('Enter')
  await expect(status).toHaveText(/ of 3$/)
  await replacement.fill('owl')
  await page.keyboard.press('Meta+f')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('h.n')
  await expect(replacement).toHaveValue('owl')
  // Nor does it get lost when there is nothing to find yet.
  await field.fill('')
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await expect(replacement).toHaveValue('owl')
  await page.keyboard.press('Escape')
  await expect(bar).toBeHidden()
  await expect(editor(hearthside)).toBeFocused()
})

test('find and replace in the editor take a backslash as it was typed', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('lines.ts', "text.split('\\n')\nparts.join(', ')\n")
  await openWide(hearthside)
  await item(hearthside, 'lines.ts').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('Meta+f')
  const field = page.getByRole('textbox', { name: 'Find in file' })
  const bar = panel(hearthside).getByRole('search').filter({ has: field })
  const status = bar.getByRole('status')
  await expect(field).toHaveValue("text.split('\\n')")
  await expect(status).toHaveText('1 of 1')

  await field.fill("', '")
  await bar.getByRole('button', { name: 'Replace', exact: true }).click()
  const replacement = bar.getByRole('textbox', { name: 'Replace with' })
  await replacement.fill("'\\n'")
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await editor(hearthside).press('Meta+s')
  await expect.poll(() => read(hearthside, 'lines.ts')).toBe("text.split('\\n')\nparts.join('\\n')\n")

  // The field has one line only, so it couldn't show several.
  await editor(hearthside).press('Meta+ArrowUp')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Meta+f')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue("', '")

  // In a regular expression it means something, also in what comes in its place.
  await bar.getByRole('button', { name: 'Regular expression' }).click()
  await field.fill('parts\\.')
  await replacement.fill('parts\\n.')
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await editor(hearthside).press('Meta+s')
  await expect.poll(() => read(hearthside, 'lines.ts')).toBe("text.split('\\n')\nparts\n.join('\\n')\n")
})

const openToReplace = async (hearthside: Hearthside, text: string) => {
  const { page } = hearthside
  hearthside.write('odd.txt', text)
  await openWide(hearthside)
  await item(hearthside, 'odd.txt').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.press('Meta+f')
  const field = page.getByRole('textbox', { name: 'Find in file' })
  const bar = panel(hearthside).getByRole('search').filter({ has: field })
  await bar.getByRole('button', { name: 'Replace', exact: true }).click()
  return { page, field, bar, status: bar.getByRole('status'), replacement: bar.getByLabel('Replace with') }
}

test('a group that took no part leaves nothing in the editor', async ({ hearthside }) => {
  const { bar, field, page, replacement, status } = await openToReplace(hearthside, 'a b a b\n')
  await bar.getByRole('button', { name: 'Regular expression' }).click()
  await field.fill('(a)|(b)')
  await field.press('Enter')
  await expect(status).toHaveText('1 of 4')
  await replacement.fill('[$1$2]')
  await replacement.press('Enter')
  await expect(editor(hearthside)).toHaveText('[a] b a b')
  await expect(status).toHaveText('2 of 4')
  await replacement.press('Enter')
  await expect(editor(hearthside)).toHaveText('[a] [b] a b')
  await field.fill('(?<!\\[)(?:(a)|(b))')
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await expect(editor(hearthside)).toHaveText('[a] [b] [a] [b]')
  await editor(hearthside).focus()
  await page.keyboard.press('Meta+z')
  await expect(editor(hearthside)).toHaveText('[a] [b] a b')
})

test('the editor finds only what it replaces', async ({ hearthside }) => {
  const { bar, field, replacement, status } = await openToReplace(hearthside, 'e \u00e9 \u2026 x\u00b2 cafe\u0301\n')
  await field.fill('e')
  // The one in the last word has its accent after it, as a letter of its own.
  await expect(status).toHaveText('2 found')
  await field.fill('.')
  await expect(status).toHaveText('None')
  await field.fill('x2')
  await expect(status).toHaveText('None')
  // However the accent is written.
  await field.fill('CAF\u00c9')
  await expect(status).toHaveText('1 found')
  await replacement.fill('bar')
  await bar.getByRole('button', { name: 'Replace all' }).click()
  await expect(editor(hearthside)).toHaveText('e \u00e9 \u2026 x\u00b2 bar')
})

test('what comes in place stays when there is nothing to find yet', async ({ hearthside }) => {
  const { field, page, replacement } = await openToReplace(hearthside, 'cat cat\n')
  await replacement.fill('dog')
  await editor(hearthside).press('Meta+a')
  await field.press('Enter')
  await expect(replacement).toHaveValue('dog')
  await editor(hearthside).press('Meta+ArrowUp')
  await page.keyboard.press('Shift+Alt+ArrowRight')
  await page.keyboard.press('Meta+g')
  await expect(field).toHaveValue('cat')
  await expect(replacement).toHaveValue('dog')
})

test('a file that opens late leaves the keyboard where the user went', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('stock.ts', 'export const quantity = 1\n')
  await openWide(hearthside)
  await expect(item(hearthside, 'stock.ts')).toBeVisible()
  await hearthside.beforeAnswers(async () => {
    await item(hearthside, 'stock.ts').click()
    await expect(tab(hearthside, 'stock.ts')).toBeVisible()
    await page.keyboard.press('Meta+Shift+h')
    await page.keyboard.type('quant')
  })
  await expect(editor(hearthside)).toBeVisible()
  await page.keyboard.type('ity')
  await expect(page.getByRole('textbox', { name: 'Search in files' })).toHaveValue('quantity')
  await expect(editor(hearthside)).toHaveText('export const quantity = 1')
})

test('a file that an agent wrote outside the project opens from its change, to read', async ({ hearthside }) => {
  const { page } = hearthside
  const path = join(hearthside.home, 'report.md')
  const link = page.getByRole('button', { name: path, exact: true })
  hearthside.write('own.ts', 'own\n')
  await hearthside.send(`outside ${path}`)
  await page.getByText(`Changed ${path}`).click()
  await link.click()
  const file = panel(hearthside).getByRole('region', { name: 'File', exact: true })
  await expect(file).toContainText(`${path}Read-only`)
  await expect(editor(hearthside)).toHaveText(`outside ${path}`)
  await expect(file.getByRole('button', { name: 'Reveal in Finder' })).toBeVisible()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(file).toBeHidden()
  await expect(panel(hearthside).getByRole('tree')).toBeVisible()

  // Another file takes its place.
  await link.click()
  await expect(file).toBeVisible()
  await page.keyboard.press('Meta+p')
  await page.keyboard.type('own.ts')
  await expect(page.getByRole('dialog').getByRole('option', { name: 'own.ts' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(file).toBeHidden()
  await expect(editor(hearthside)).toHaveText('own')

  rmSync(path)
  await link.click()
  await expect(page.getByRole('alert')).toContainText('report.md is no longer there.')
})

test('a file that an agent wrote outside the project opens from its reply', async ({ hearthside }) => {
  const { page } = hearthside
  const path = join(hearthside.home, 'queues.md')
  const reply = hearthside.transcript()
  const file = panel(hearthside).getByRole('region', { name: 'File', exact: true })
  await hearthside.send(`outside ${path}`)
  await expect(reply).toContainText('It is there.')
  await hearthside.send(`say Not \`/etc/hosts\` but \`${path}:3\`, \`../../queues.md\` or \`queues.md\`.`)
  await expect(reply.getByRole('code').filter({ hasText: '/etc/hosts' })).toBeVisible()
  await expect(reply.getByRole('button', { name: '/etc/hosts' })).toHaveCount(0)
  for (const text of [`${path}:3`, '../../queues.md', 'queues.md']) {
    await reply.getByRole('button', { name: text, exact: true }).click()
    await expect(editor(hearthside)).toHaveText(`outside ${path}`)
    await expect(file.getByText('Read-only')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(file).toBeHidden()
  }
  // The project's own comes first.
  hearthside.write('docs/queues.md', 'own\n')
  await reply.getByRole('button', { name: 'queues.md', exact: true }).click()
  await expect(editor(hearthside)).toHaveText('own')
  await expect(file).toBeHidden()
})

test('the name of any file that an agent wrote outside the project opens it', async ({ hearthside }) => {
  const path = join(hearthside.home, 'results.csv')
  const reply = hearthside.transcript()
  const link = reply.getByRole('button', { name: 'results.csv:1', exact: true })
  await hearthside.send(`outside ${path}`)
  await expect(reply).toContainText('It is there.')
  await hearthside.send('say In `results.csv:1`, not `other.csv`.')
  await expect(reply.getByRole('code').filter({ hasText: 'other.csv' })).toBeVisible()
  await expect(reply.getByRole('button', { name: 'other.csv' })).toHaveCount(0)
  await link.click()
  await expect(editor(hearthside)).toHaveText(`outside ${path}`)
  // The project's own comes first.
  hearthside.write('docs/results.csv', 'own\n')
  await link.click()
  await expect(editor(hearthside)).toHaveText('own')
})

test('the path of a file that git ignores opens it, not one of its name elsewhere', async ({ hearthside }) => {
  const { page } = hearthside
  const own = join(hearthside.project, 'report.md')
  const other = join(hearthside.home, 'report.md')
  const reply = hearthside.transcript()
  hearthside.write('.gitignore', 'report.md\n')
  await hearthside.send(`outside ${own}`)
  await page.getByText('Changed report.md').click()
  await hearthside.send(`outside ${other}`)
  await hearthside.send(`say Not \`${other}\` but \`${own}\` or \`./report.md\`.`)
  for (const text of ['report.md', own, './report.md']) {
    await reply.getByRole('button', { name: other, exact: true }).click()
    await expect(editor(hearthside)).toHaveText(`outside ${other}`)
    await reply.getByRole('button', { name: text, exact: true }).click()
    await expect(editor(hearthside)).toHaveText(`outside ${own}`)
  }
})

/** What would open in the browser is only written down. */
const catchPages = ({ app }: Hearthside) =>
  app.evaluate(({ app }) => {
    const opened: Array<ReadonlyArray<string>> = []
    Object.assign(globalThis, { opened })
    app.getApplicationInfoForProtocol = async () => ({ path: '/Browser.app', name: 'Browser', icon: null as never })
    const processes = process.getBuiltinModule('node:child_process')
    Object.assign(processes, {
      execFile: (
        file: string,
        args: ReadonlyArray<string>,
        _: unknown,
        done: (...all: ReadonlyArray<unknown>) => void,
      ) => {
        // On battery the app also asks how full it is.
        if (file === '/usr/bin/open') opened.push([file, ...args])
        done(null, '', '')
      },
    })
    process.getBuiltinModule('node:module').syncBuiltinESMExports()
  })
const pages = ({ app }: Hearthside) =>
  app.evaluate(() => (globalThis as unknown as { opened: ReadonlyArray<ReadonlyArray<string>> }).opened)

test('a page that an agent made opens in the browser', async ({ hearthside }) => {
  const { page } = hearthside
  await catchPages(hearthside)
  hearthside.write('docs/queues.html', '<h1>Queues</h1>\n')
  const inBrowser = (path: string) => ['/usr/bin/open', '-a', '/Browser.app', path]
  await hearthside.send('say See `docs/queues.html` and `src/a.ts`.')
  const reply = hearthside.transcript()
  await expect(reply.getByRole('button', { name: 'src/a.ts' })).toHaveCount(1)
  const globe = reply.getByRole('button', { name: /in browser$/ })
  await expect(globe).toHaveCount(1)
  await globe.click()
  await expect.poll(() => pages(hearthside)).toEqual([inBrowser(join(hearthside.project, 'docs/queues.html'))])

  await reply.getByRole('button', { name: 'docs/queues.html', exact: true }).click()
  await expect(editor(hearthside)).toContainText('<h1>')
  await panel(hearthside).getByRole('button', { name: 'Open in browser' }).click()
  await expect.poll(async () => (await pages(hearthside)).length).toBe(2)

  const path = join(hearthside.home, 'written.html')
  await hearthside.send(`outside ${path}`)
  await page.getByText(`Changed ${path}`).click()
  await page.getByRole('button', { name: `Open ${path} in browser` }).click()
  await expect.poll(async () => (await pages(hearthside)).at(-1)).toEqual(inBrowser(path))
  await page.getByRole('button', { name: path, exact: true }).click()
  const file = panel(hearthside).getByRole('region', { name: 'File', exact: true })
  await file.getByRole('button', { name: 'Open in browser' }).click()
  await expect.poll(async () => (await pages(hearthside)).length).toBe(4)
})

test('a file outside the project takes the keyboard only when it is opened', async ({ hearthside }) => {
  const { page } = hearthside
  const path = join(hearthside.home, 'report.md')
  const link = page.getByRole('button', { name: path, exact: true })
  const message = page.getByLabel('Message', { exact: true })
  const file = panel(hearthside).getByRole('region', { name: 'File', exact: true })
  await hearthside.send(`outside ${path}`)
  await page.getByText(`Changed ${path}`).click()
  await expect(link).toBeVisible()
  await hearthside.beforeAnswers(async () => {
    await link.click()
    await message.click()
    await page.keyboard.type('one ')
  })
  await expect(file).toBeVisible()
  await page.keyboard.type('two ')
  await expect(message).toHaveValue('one two ')

  await link.click()
  await expect(editor(hearthside)).toBeFocused()
  await hearthside.panel('Changes')
  await expect(file).toBeHidden()
  await message.click()
  await page.keyboard.press('Meta+Shift+e')
  await expect(file).toBeVisible()
  await page.keyboard.type('three')
  await expect(message).toHaveValue('one two three')
})

test('a file that keeps tests from running comes before one from outside the project', async ({ hearthside }) => {
  const { page } = hearthside
  const path = join(hearthside.home, 'report.md')
  hearthside.write('.gitignore', 'node_modules\n')
  hearthside.write('package.json', '{"devDependencies":{"vitest":"1"}}')
  hearthside.write('node_modules/.bin/vitest', '#!/bin/sh\necho ran\n')
  chmodSync(join(hearthside.project, 'node_modules/.bin/vitest'), 0o755)
  hearthside.write('a.test.ts', "it('adds', () => {})\n")
  await hearthside.panel('Files')
  await item(hearthside, 'a.test.ts').click()
  await panel(hearthside).getByTitle('Run this test').click()
  await expect(page.locator('.xterm-rows')).toContainText('ran')
  await editor(hearthside).click()
  await page.keyboard.type('mine ')

  await hearthside.send(`outside ${path}`)
  await page.getByText(`Changed ${path}`).click()
  await page.getByRole('button', { name: path, exact: true }).click()
  await expect(panel(hearthside).getByRole('region', { name: 'File', exact: true })).toBeVisible()
  hearthside.write('a.test.ts', "it('subtracts', () => {})\n")
  await page.keyboard.press('Meta+Alt+r')
  await expect(panel(hearthside).getByRole('alert')).toContainText('Changed on disk')
})

test('the tree comes back with its folder', async ({ hearthside }) => {
  hearthside.write('src/app.ts', '')
  await hearthside.panel('Files')
  await item(hearthside, 'src').click()
  await expect(item(hearthside, 'app.ts')).toBeVisible()
  renameSync(hearthside.project, `${hearthside.project}-away`)
  const gone = panel(hearthside).getByText('The folder is not there any more.')
  await expect(gone).toBeVisible()
  renameSync(`${hearthside.project}-away`, hearthside.project)
  await expect(item(hearthside, 'app.ts')).toBeVisible()
  await expect(gone).toBeHidden()
})

test('the tree and the open file come once the folder is there, also when it wasn’t at the start', async ({
  hearthside,
}) => {
  hearthside.write('src/app.ts', 'const a = 1')
  await openWide(hearthside)
  await item(hearthside, 'src').click()
  await item(hearthside, 'app.ts').click()
  await expect(editor(hearthside)).toHaveText('const a = 1')
  await hearthside.app.close()
  renameSync(hearthside.project, `${hearthside.project}-away`)
  await hearthside.launch()
  // In the tree, and for the file.
  const gone = panel(hearthside).getByText('folder is gone')
  await expect(gone).toHaveCount(2)
  // The search takes the place of the tree.
  const search = hearthside.page.getByRole('textbox', { name: 'Search in files' })
  await search.fill('const')
  await expect(item(hearthside, 'app.ts')).toHaveCount(0)
  await expect(panel(hearthside).getByText('Searching…')).toHaveCount(0)
  await expect(gone).toHaveCount(2)
  renameSync(`${hearthside.project}-away`, hearthside.project)
  await expect(gone).toHaveCount(0, { timeout: 20_000 })
  await expect(panel(hearthside).getByText('1 line in 1 file')).toBeVisible()
  await search.fill('')
  await expect(item(hearthside, 'app.ts')).toBeVisible()
  await expect(editor(hearthside)).toHaveText('const a = 1')
})

test('a file is shown as it is, whatever is opened right after a tool wrote it', async ({ hearthside }) => {
  const { page } = hearthside
  // Each is elsewhere, so it is watched by itself.
  const elsewhere = Array.from({ length: 20 }, (_, index) => `elsewhere ${index}`)
  for (const name of elsewhere) {
    mkdirSync(join(hearthside.home, name))
    symlinkSync(join(hearthside.home, name), join(hearthside.project, name))
  }
  hearthside.write('app.ts', 'start')
  await openWide(hearthside)
  await item(hearthside, 'app.ts').click()
  await expect(editor(hearthside)).toHaveText('start')
  for (const name of elsewhere) {
    const row = await item(hearthside, name).elementHandle()
    // macOS tells of the first at once, and holds back what follows.
    hearthside.write('other.ts', name)
    await page.waitForTimeout(20)
    hearthside.write('app.ts', name)
    await row?.evaluate((row) => (row as HTMLElement).click())
    await expect(editor(hearthside)).toHaveText(name)
  }
})

test('a folder that may not be read says so in the tree', async ({ hearthside }) => {
  const locked = join(hearthside.project, 'locked')
  mkdirSync(locked)
  chmodSync(locked, 0o000)
  try {
    await openWide(hearthside)
    await item(hearthside, 'locked').click()
    await expect(panel(hearthside).getByRole('treeitem').first()).toHaveText('lockedYou may not read this folder.')
  } finally {
    chmodSync(locked, 0o755)
  }
})

test('a held key moves one file to the Trash, and opens a folder once', async ({ hearthside }) => {
  const { app, page } = hearthside
  for (const name of ['a', 'b', 'c', 'd']) hearthside.write(`${name}.txt`, name)
  hearthside.write('src/app.ts', '1')
  await app.evaluate(({ shell }) => {
    shell.trashItem = async (path) => process.getBuiltinModule('node:fs').rmSync(path)
  })
  await openWide(hearthside)
  await item(hearthside, 'src').click()
  await expect(item(hearthside, 'app.ts')).toBeVisible()
  for (const key of ['Enter', 'Space']) {
    for (let held = 0; held < 4; held++) await page.keyboard.down(key)
    await page.keyboard.up(key)
    await expect(item(hearthside, 'app.ts')).toBeVisible({ visible: key === 'Space' })
  }
  await page.keyboard.type('a.')
  await page.keyboard.down('Meta')
  for (let held = 0; held < 5; held++) {
    await page.keyboard.down('Backspace')
    await page.waitForTimeout(300)
  }
  const files = panel(hearthside).getByRole('treeitem', { name: '.txt' })
  await expect(files).toHaveText(['b.txt', 'c.txt', 'd.txt'])
  await page.keyboard.up('Backspace')
  await page.keyboard.press('Backspace')
  await expect(files).toHaveText(['c.txt', 'd.txt'])
  await page.keyboard.up('Meta')
})

test('commands about the open file show it when the search covers it', async ({ hearthside }) => {
  const { app, page } = hearthside
  hearthside.write('cart.ts', 'one\ntwo\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Cart')
  hearthside.write('cart.ts', 'one\ntwo and more\n')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900))
  await hearthside.panel('Files')
  await item(hearthside, 'cart.ts').click()
  await expect(editor(hearthside)).toBeFocused()
  await expect(panel(hearthside).locator('.cm-change-changed')).toHaveCount(1)
  await page.keyboard.press('Meta+\\')
  const left = panel(hearthside).getByRole('region', { name: 'Left half' }).locator('.cm-content')
  const right = panel(hearthside).getByRole('region', { name: 'Right half' }).locator('.cm-content')
  await expect(right).toBeFocused()
  const result = panel(hearthside).getByRole('region', { name: 'cart.ts' }).getByRole('button')
  const search = async () => {
    await page.keyboard.press('Meta+Shift+f')
    await page.getByRole('textbox', { name: 'Search in files' }).fill('one')
    await expect(result).toBeVisible()
    await expect(right).toBeHidden()
  }
  await search()
  // Saving isn't about seeing the file.
  await page.keyboard.press('Meta+s')
  await expect(result).toBeVisible()
  await expect(right).toBeHidden()

  await page.keyboard.press('Alt+F5')
  await expect(right).toBeFocused()
  await expect(right.locator('.cm-activeLine')).toHaveText('two and more')
  await expect(left).toBeVisible()
  await search()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('show blame')
  await page.keyboard.press('Enter')
  await expect(panel(hearthside).locator('.cm-blame')).toHaveCount(2)
  await expect(panel(hearthside).locator('.cm-blame').last()).toBeVisible()
  // The results are still there to go back to.
  await panel(hearthside).getByRole('button', { name: 'All files' }).last().click()
  await expect(result).toBeVisible()
})

test('a command that shows the covered editor again stays in the half it is for', async ({ hearthside }) => {
  const { app, page } = hearthside
  hearthside.write('left.ts', 'one\n')
  hearthside.write('right.ts', 'one\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Both')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900))
  await hearthside.panel('Files')
  await item(hearthside, 'left.ts').click()
  await expect(editor(hearthside)).toBeFocused()
  await page.keyboard.press('Meta+\\')
  const left = panel(hearthside).getByRole('region', { name: 'Left half' }).locator('.cm-content')
  const right = panel(hearthside).getByRole('region', { name: 'Right half' }).locator('.cm-content')
  await expect(right).toBeFocused()
  await page.keyboard.press('Meta+p')
  await page.keyboard.type('right.ts')
  await expect(page.getByRole('dialog').getByRole('option').first()).toContainText('right.ts')
  await page.keyboard.press('Enter')
  await expect(panel(hearthside).getByRole('tab', { name: 'right.ts' })).toHaveAttribute('aria-selected', 'true')
  await expect(right).toBeFocused()
  const command = async (name: string) => {
    await page.keyboard.press('Meta+Shift+f')
    await page.getByRole('textbox', { name: 'Search in files' }).fill('one')
    await expect(right).toBeHidden()
    await page.keyboard.press('Meta+k')
    await page.keyboard.type(name)
    await page.keyboard.press('Enter')
    await expect(right).toBeVisible()
  }
  await command('show blame')
  await expect(right).toBeFocused()
  await command('go to the other half')
  await expect(left).toBeFocused()
  await command('go to the other half')
  await expect(right).toBeFocused()
})
