import { readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { installLanguageServer } from '../languageServer.ts'
import { drawLate, expect, type Hearthside, test } from './harness.ts'

const setUp = async (hearthside: Hearthside, options?: Parameters<typeof installLanguageServer>[1]) => {
  const told = installLanguageServer(hearthside.project, options)
  hearthside.write('.gitignore', 'node_modules\n')
  hearthside.write('price.ts', 'def price\nuse price\n')
  hearthside.write('total.ts', 'def total\nprice and price\nMEH then BAD\n')
  // What has only just been written may not be renamed in yet.
  for (const path of ['price.ts', 'total.ts']) utimesSync(join(hearthside.project, path), 1, 1)
  await hearthside.panel('Files')
  const { page } = hearthside
  const panel = page.getByRole('complementary', { name: 'Files' })
  const bar = panel.getByRole('region', { name: 'Language' })
  const editor = panel.locator('.cm-content')
  // Wide, so that the tree stays next to the editor.
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  const open = (name: string) => panel.getByRole('treeitem', { name, exact: true }).click()
  /** Puts the cursor in a line (from 1), after some characters. */
  const goTo = async (line: number, character: number) => {
    await editor
      .locator('.cm-line')
      .nth(line - 1)
      .click()
    await page.keyboard.press('Meta+ArrowLeft')
    for (let at = 0; at < character; at++) await page.keyboard.press('ArrowRight')
  }
  const onDisk = (path: string) => readFileSync(join(hearthside.project, path), 'utf8')
  return { bar, editor, goTo, onDisk, open, page, panel, told }
}

test('problems follow the text, and go to the chat', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel, told } = await setUp(hearthside)
  await open('README.md')
  await expect(editor).toContainText('Shop')
  await expect(bar).toBeHidden()
  await editor.click()
  await page.keyboard.press('F12')
  await expect(bar).toHaveText('No language server for this file.')
  // No file that it is for, no server.
  expect(told()).toEqual([])

  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  await expect(editor.locator('.cm-lintRange-error')).toHaveText('BAD')
  await expect(editor.locator('.cm-lintRange-warning')).toHaveText('MEH')
  await expect(panel.locator('.cm-lint-marker')).toHaveCount(1)

  // Lines above move them at once, and an answer about the new text comes.
  await goTo(1, 0)
  await page.keyboard.type('BAD ')
  await expect(editor.locator('.cm-lintRange-error')).toHaveText(['BAD', 'BAD'])
  await expect(bar).toContainText('3 problems')
  await goTo(4, 0)
  await page.keyboard.press('F8')
  await expect(bar.getByRole('status')).toHaveText('BAD is not good')
  await page.keyboard.press('Shift+F8')
  await page.keyboard.press('Shift+F8')
  await expect(bar.getByRole('status')).toHaveText('MEH is not good')
  await bar.getByRole('button', { name: 'Next problem' }).click()
  await expect(bar.getByRole('status')).toHaveText('BAD is not good')

  // An agent changes another file, and the server hears of it.
  hearthside.write('price.ts', 'def price\n')
  await expect
    .poll(() =>
      told().some(({ method, params }) => method.endsWith('WatchedFiles') && /price/.test(JSON.stringify(params))),
    )
    .toBe(true)

  // Another tab and back: still there.
  await open('price.ts')
  await expect(editor).toContainText('def price')
  await panel.getByRole('tab', { name: 'total.ts' }).click()
  await expect(editor.locator('.cm-lintRange-error')).toHaveText(['BAD', 'BAD'])

  await bar.getByRole('button', { name: 'Send problems to chat' }).click()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(
    'Problems:\n- total.ts:1 error: BAD is not good (fake 7)\n- total.ts:3 warning: MEH is not good (fake 7)\n- total.ts:3 error: BAD is not good (fake 7)\n\n',
  )
  await expect(message).toBeFocused()

  await message.fill('Why?')
  await editor.locator('.cm-line').first().click()
  await drawLate(page)
  await page.keyboard.press('Meta+l')
  await page.keyboard.type('Here?')
  await expect(message).toHaveValue('Why?\n\n`total.ts:1`\n\nHere?')
})

test('says why there is nothing while a fork’s branch is checked out', async ({ hearthside }) => {
  const { bar, editor, open, page } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  hearthside.git('switch', '-qc', 'patch')
  hearthside.git('config', 'branch.patch.merge', 'refs/pull/7/head')
  await expect(bar).toHaveText('From a fork: language servers and formatting are off.')
  await expect(editor.locator('.cm-lintRange-error')).toHaveCount(0)
  await editor.locator('.cm-line').first().click()
  await page.keyboard.press('Shift+Alt+f')
  await expect(bar).toHaveText('From a fork: language servers and formatting are off.')
  hearthside.git('switch', '-q', 'main')
  await expect(bar).toContainText('2 problems')
})

test('what a name is, where it is from and where it is used', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')

  const tooltip = page.locator('.cm-tooltip-hover')
  // News from the language server closes it, until the pointer moves again.
  await expect(async () => {
    await page.mouse.move(0, 0)
    await editor
      .locator('.cm-line')
      .nth(1)
      .hover({ position: { x: 20, y: 8 } })
    await expect(tooltip).toContainText('const price: string', { timeout: 3000 })
  }).toPass()
  await expect(tooltip.locator('strong')).toHaveText('price')
  await expect(tooltip.locator('img')).toHaveCount(0)

  await goTo(2, 2)
  await page.keyboard.press('F12')
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')
  await expect(editor).toBeFocused()
  await page.keyboard.type('X')
  await expect(editor.locator('.cm-line').first()).toHaveText('def Xprice')
  await page.keyboard.press('Meta+z')

  await panel.getByRole('tab', { name: 'total.ts' }).click()
  await editor
    .locator('.cm-line')
    .nth(1)
    .click({ position: { x: 20, y: 8 }, modifiers: ['Meta'] })
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')

  await goTo(1, 5)
  await page.keyboard.press('Shift+F12')
  const found = panel.getByRole('region', { name: 'Found' })
  await expect(found.getByRole('status')).toHaveText('price: 3 lines in 2 files')
  await found.getByRole('button', { name: 'price and price' }).first().click()
  await expect(panel.getByRole('tab', { selected: true })).toContainText('total.ts')
  // It lasts until the next search.
  await panel.getByRole('button', { name: 'Show the chat too' }).click()
  await hearthside.panel('Changes')
  await hearthside.panel('Files')
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  await expect(found).toBeVisible()
  await panel.getByLabel('Search in files').fill('x')
  await expect(found).toBeHidden()
  await panel.getByLabel('Search in files').press('Escape')

  await editor.click()
  await page.keyboard.press('Meta+Shift+o')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveText([/total/])
  await page.keyboard.press('Escape')
  // Gone, not just hidden: until then it takes the next one with it.
  await expect(page.locator('dialog')).toHaveCount(0)
  await page.keyboard.press('Meta+t')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.type('pri')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveText([/price.*price\.ts/])
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')
})

test('a click and ⌘⇧O wait for a language server that is only just looked for', async ({ hearthside }) => {
  const { editor, goTo, open, page, panel } = await setUp(hearthside)
  await open('total.ts')
  await expect(editor.locator('.cm-line').first()).toHaveText('def total')
  await page.keyboard.press('Meta+Shift+o')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveText([/total/])
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)

  await open('price.ts')
  await expect(editor.locator('.cm-line').first()).toHaveText('def price')
  await goTo(1, 0)
  await panel.getByRole('button', { name: 'Close price.ts' }).click()
  await panel.getByRole('button', { name: 'Close total.ts' }).click()
  await open('total.ts')
  await editor
    .locator('.cm-line')
    .nth(1)
    .click({ position: { x: 20, y: 8 }, modifiers: ['Meta'] })
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')
})

test('finds the symbols of a file that was still being read', async ({ hearthside }) => {
  const { editor, open, page, panel } = await setUp(hearthside)
  const palette = page.getByRole('dialog', { name: 'Open file' })
  await expect(panel.getByRole('treeitem', { name: 'total.ts' })).toBeVisible()
  for (const [name, text, symbol, note] of [
    ['total.ts', 'def total', 'total', 'Open a file with a language server first.'],
    ['README.md', 'Shop', 'Shop', 'No headings.'],
  ] as const) {
    await hearthside.beforeAnswers(async () => {
      await open(name)
      await page.keyboard.press('Meta+p')
      await page.keyboard.type('@')
      await expect(palette.getByRole('status')).toHaveText(note)
    })
    await expect(palette.getByRole('option', { name: symbol })).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(palette).toBeHidden()
    await expect(editor).toContainText(text)
  }
})

test('finds symbols of the project without an open file', async ({ hearthside }) => {
  const { editor, open, page, panel, told } = await setUp(hearthside)
  await panel.getByRole('button', { name: 'Show the chat too' }).click()
  await hearthside.panel('Changes')
  const dialog = page.getByRole('dialog')
  await page.keyboard.press('Meta+t')
  await expect(dialog.getByRole('status')).toHaveText('Type a name.')
  await page.keyboard.type('t')
  await expect(dialog.getByRole('status')).toHaveText('Type at least two letters.')
  await page.keyboard.type('here')
  await expect(dialog.getByRole('status')).toHaveText('Nothing found.')
  expect(told()).toEqual([])
  for (let letters = 5; letters > 0; letters--) await page.keyboard.press('Backspace')
  await page.keyboard.type('pri')
  // Without waiting: Enter does, until there is something.
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')
  await expect(editor.locator('.cm-activeLine')).toHaveText('def price')

  // One that no server is for is as good as none.
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  await open('README.md')
  await page.keyboard.press('Meta+t')
  await page.keyboard.type('tot')
  await expect(dialog.getByRole('option')).toHaveText([/total.*total\.ts/])
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)

  hearthside.git('switch', '-qc', 'patch')
  hearthside.git('config', 'branch.patch.merge', 'refs/pull/7/head')
  await page.keyboard.press('Meta+t')
  await page.keyboard.type('tot')
  await expect(dialog.getByRole('status')).toHaveText('From a fork: language servers and formatting are off.')
})

test('finds symbols of the project that the open file’s server can’t know', async ({ hearthside }) => {
  const { bar, open, page } = await setUp(hearthside)
  hearthside.write('a.go', 'def priceless\n')
  await open('total.ts')
  await expect(bar).toContainText('TypeScript')
  const dialog = page.getByRole('dialog')
  await page.keyboard.press('Meta+t')
  await page.keyboard.type('price')
  await expect(dialog.getByRole('option', { name: /price\.ts/ })).toBeVisible()
  await expect(dialog.getByRole('status')).toHaveText('There may be more.')
  await page.keyboard.type('y')
  await expect(dialog.getByRole('status')).toHaveText('TypeScript found nothing.')
})

test('a search for symbols ends with the next one, and with the window', async ({ hearthside }) => {
  const { bar, goTo, open, page, told } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('TypeScript')
  await goTo(1, 5)
  const hold = join(hearthside.project, '..', 'typescript-language-server.log.hold')
  writeFileSync(hold, '')
  const asked = () => told().flatMap(({ method, params }) => (method === 'workspace/symbol' ? [params.query] : []))
  await page.keyboard.press('Meta+t')
  await page.keyboard.type('pri')
  await expect.poll(asked).toEqual(['pri'])
  await page.keyboard.type('ce')
  // The server still has no answer to the first.
  await expect.poll(asked).toEqual(['pri', 'price'])
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)
  await page.keyboard.press('Shift+F12')
  await expect.poll(() => told().some(({ method }) => method === 'textDocument/references')).toBe(true)
  rmSync(hold)
})

test('shows a definition outside the folder over the file, to read', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel } = await setUp(hearthside)
  const far = join(hearthside.project, '..', 'far.ts')
  writeFileSync(far, `${'\n'.repeat(200)}  def far\n`)
  hearthside.write('near.ts', 'far away\n')
  await open('near.ts')
  await expect(bar).toHaveText('TypeScript')
  const definition = panel.getByRole('region', { name: 'Definition' })
  const tree = await panel.getByRole('treeitem').allTextContents()
  await goTo(1, 1)
  await page.keyboard.press('F12')
  await expect(definition).toContainText('far.tsRead-only')
  await expect(editor.locator('.cm-activeLine')).toHaveText('  def far', { useInnerText: true })
  await expect(editor).toBeFocused()
  await page.keyboard.type('X')
  await expect(editor.locator('.cm-activeLine')).toHaveText('  def far', { useInnerText: true })
  await expect(panel.getByRole('tab')).toHaveText(['near.ts'])
  expect(await panel.getByRole('treeitem').allTextContents()).toEqual(tree)

  // Escape goes back to where it was asked.
  await page.keyboard.press('Escape')
  await expect(definition).toBeHidden()
  await expect(editor).toBeFocused()
  await page.keyboard.type('X')
  await expect(editor.locator('.cm-line').first()).toHaveText('fXar away')
  await page.keyboard.press('Meta+z')

  await page.keyboard.press('F12')
  await expect(definition).toBeVisible()
  await open('near.ts')
  await expect(definition).toBeHidden()
})

test('shows where a name is from, or that nobody knows, when the search covers the file', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel } = await setUp(hearthside)
  writeFileSync(join(hearthside.project, '..', 'far.ts'), 'def far\n')
  hearthside.write('near.ts', 'far away\n')
  await open('near.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(1, 1)
  await panel.getByRole('button', { name: 'Show the chat too' }).click()
  const command = async (name: string) => {
    await page.keyboard.press('Meta+Shift+f')
    await panel.getByLabel('Search in files').fill('away')
    await expect(editor).toBeHidden()
    await page.keyboard.press('Meta+k')
    await page.keyboard.type(name)
    await page.keyboard.press('Enter')
  }
  await command('go to definition')
  const definition = panel.getByRole('region', { name: 'Definition' })
  await expect(definition).toBeVisible()
  await expect(editor).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(definition).toBeHidden()
  await expect(editor).toBeFocused()
  await page.keyboard.press('Meta+ArrowRight')
  await command('go to definition')
  await expect(bar.getByRole('status')).toHaveText('No definition found.')
  await page.keyboard.press('Meta+ArrowDown')
  await command('find references')
  await expect(bar.getByRole('status')).toHaveText('No references found.')
})

test('what is found late leaves you where you went meanwhile', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel, told } = await setUp(hearthside)
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1500, 900))
  writeFileSync(join(hearthside.project, '..', 'far.ts'), 'def far\n')
  hearthside.write('near.ts', 'far price BAD\n')
  await panel.getByRole('button', { name: 'Show the chat too' }).click()
  await hearthside.send('hello')
  await open('near.ts')
  await expect(bar).toContainText('1 problem')
  const message = page.getByLabel('Message', { exact: true })
  const note = bar.getByRole('status')
  const hold = join(hearthside.project, '..', 'typescript-language-server.log.hold')
  const asked = (what: string) => told().filter(({ method }) => method === `textDocument/${what}`).length
  /** Asks for something at a character of the first line, and does something else before the answer. */
  const askAt = async (character: number, keys: string, what: string, meanwhile: () => Promise<void>) => {
    writeFileSync(hold, what)
    await goTo(1, character)
    const before = asked(what)
    await page.keyboard.press(keys)
    await expect.poll(() => asked(what)).toBeGreaterThan(before)
    await meanwhile()
    rmSync(hold)
  }
  const write = (text: string) => async () => {
    await message.click()
    await page.keyboard.type(text)
  }

  await askAt(5, 'F12', 'definition', write('one'))
  await expect(note).toHaveText('Found in price.ts:1')
  await expect(panel.getByRole('tab')).toHaveText(['near.ts'])
  await expect(message).toBeFocused()

  await askAt(1, 'F12', 'definition', write('two'))
  // The bar cuts off the end of what is long.
  await expect(note).toHaveText(/^Found in far\.ts:1, \/./)
  await expect(panel.getByRole('region', { name: 'Definition' })).toBeHidden()
  await expect(message).toBeFocused()

  await askAt(11, 'Meta+.', 'codeAction', write('three'))
  await expect(note).toHaveText('Quick fixes found. Ask again to see them.')
  await expect(page.locator('dialog')).toHaveCount(0)
  await expect(message).toBeFocused()
  await expect(message).toHaveValue('onetwothree')

  await askAt(5, 'Shift+F12', 'references', write('four'))
  await expect(note).toHaveText('References found. Ask again to see them.')
  await expect(panel.getByRole('region', { name: 'Found' })).toBeHidden()
  await expect(message).toBeFocused()

  // The search that somebody went back to stays, too.
  await askAt(5, 'F12', 'definition', async () => {
    await page.keyboard.press('Meta+Shift+f')
    await page.keyboard.type('price')
  })
  const search = panel.getByLabel('Search in files')
  await expect(note).toHaveText('Found in price.ts:1')
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('price')

  await askAt(5, 'F12', 'definition', () => hearthside.newThread())
  await expect(note).toHaveText('Found in price.ts:1')
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await expect(message).toBeFocused()

  // Whoever waits gets there.
  await askAt(5, 'F12', 'definition', async () => {
    await expect(note).toHaveText('Looking…')
    await page.keyboard.press('Meta')
  })
  await expect(panel.getByRole('tab', { selected: true })).toContainText('price.ts')
  await expect(editor).toBeFocused()
})

test('says that a linter can’t look, not that there is nothing', async ({ hearthside }) => {
  const { bar, goTo, open, page, panel } = await setUp(hearthside, { command: 'biome', symbols: false })
  await open('price.ts')
  await expect(bar).toHaveText('Biome')
  await goTo(2, 5)
  await page.keyboard.press('Shift+F12')
  await expect(panel.getByText('Biome can’t look up references.')).toBeVisible()
  await page.keyboard.press('Meta+p')
  await page.keyboard.type('@')
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText('Biome can’t list symbols.')
})

test('completions and the parameters of a call', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  await goTo(1, 0)
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('pri')
  const choices = page.locator('.cm-tooltip-autocomplete').getByRole('option')
  await expect(choices).toHaveText([/priceOf/, /priceList/])
  await expect(page.locator('.cm-completionInfo')).toContainText('About priceOf')
  // Keys are for the text until a moment after the list came, so not by key here.
  await choices.nth(1).click()
  // With its import.
  await expect(editor.locator('.cm-line')).toHaveText([
    'import priceList',
    'def total',
    'price and price',
    'MEH then BAD',
    'priceList',
  ])

  await page.keyboard.type('(')
  const signature = page.locator('.cm-signature')
  await expect(signature.locator('b')).toHaveText('cents: number')
  await page.keyboard.type('5, ')
  await expect(signature.locator('b')).toHaveText('currency: string')
  await page.keyboard.press('Escape')
  await expect(signature).toBeHidden()
})

test('completes the rest of a name with a # or a hyphen', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page } = await setUp(hearthside)
  await open('price.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(2, 0)
  await page.keyboard.press('Meta+ArrowDown')
  const choice = page.locator('.cm-tooltip-autocomplete').getByRole('option', { name: /#secret|aria-label/ })
  for (const typed of ['this.#', ' this.#s', ' aria-l']) {
    await page.keyboard.type(typed)
    await choice.click()
    await expect(choice).toBeHidden()
  }
  await expect(editor.locator('.cm-line').last()).toHaveText('this.#secret this.#secret aria-label')
})

test('unsaved text gets its language server once the folder is there, also when it wasn’t at the start', async ({
  hearthside,
}) => {
  const { bar, editor, goTo, open, page } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  await editor.click()
  await goTo(1, 0)
  await page.keyboard.type('BAD ')
  await expect(bar).toContainText('3 problems')
  await hearthside.app.close()
  renameSync(hearthside.project, `${hearthside.project}-away`)
  await hearthside.launch()
  const panel = hearthside.page.getByRole('complementary', { name: 'Files' })
  await expect(panel.getByText('folder is gone').first()).toBeVisible()
  renameSync(`${hearthside.project}-away`, hearthside.project)
  await expect(panel.getByRole('region', { name: 'Language' })).toContainText('3 problems', { timeout: 20_000 })
})

test('a new name everywhere, in saved and unsaved files', async ({ hearthside }) => {
  const { bar, editor, goTo, onDisk, open, page, panel } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  await goTo(1, 0)
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('price unsaved')
  await goTo(2, 1)
  await page.keyboard.press('F2')
  await expect(page.getByLabel('New name')).toBeFocused()
  await page.keyboard.type('cost')
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('region', { name: 'Found' }).getByRole('status')).toHaveText(
    'Renamed to cost: 4 lines in 2 files',
  )
  await expect(editor.locator('.cm-line')).toHaveText(['def total', 'cost and cost', 'MEH then BAD', 'cost unsaved'])
  expect(onDisk('price.ts')).toBe('def cost\nuse cost\n')
  // Unsaved text stays the user's to save.
  expect(onDisk('total.ts')).toContain('price and price')
  await page.keyboard.press('Meta+z')
  await expect(editor.locator('.cm-line').nth(1)).toHaveText('price and price')
})

test('a private name stays private', async ({ hearthside }) => {
  const { editor, goTo, open, page, panel } = await setUp(hearthside)
  hearthside.write('box.ts', 'class Box { #secret = 1 }\n')
  utimesSync(join(hearthside.project, 'box.ts'), 1, 1)
  await open('box.ts')
  await goTo(1, 15)
  await page.keyboard.press('F2')
  await expect(page.getByLabel('New name')).toHaveValue('#secret')
  await page.keyboard.type('code')
  await page.keyboard.press('Enter')
  await expect(editor.locator('.cm-line').first()).toHaveText('class Box { #code = 1 }')
  await page.keyboard.press('Shift+F12')
  await expect(panel.getByRole('region', { name: 'Found' }).getByRole('status')).toHaveText('#code: 1 line in 1 file')
})

test('looks up and renames a text by a word in it', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, panel, told } = await setUp(hearthside)
  hearthside.write('go.ts', "go('/users')\n")
  utimesSync(join(hearthside.project, 'go.ts'), 1, 1)
  await open('go.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(1, 4)
  await page.keyboard.press('F2')
  await expect(page.getByLabel('New name')).toHaveValue('/users')
  await page.keyboard.type('people')
  await page.keyboard.press('Enter')
  await expect(editor.locator('.cm-line').first()).toHaveText("go('/people')")
  const renames = told().filter(({ method }) => method === 'textDocument/rename')
  expect(renames.map(({ params }) => params.position)).toEqual([{ line: 0, character: 5 }])
  await goTo(1, 4)
  await page.keyboard.press('Shift+F12')
  await expect(panel.getByRole('region', { name: 'Found' }).getByRole('status')).toHaveText('/people: 1 line in 1 file')
})

test('keeps the spaces around a text that is renamed', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page, told } = await setUp(hearthside)
  hearthside.write('go.ts', "go('users ')\n")
  utimesSync(join(hearthside.project, 'go.ts'), 1, 1)
  await open('go.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(1, 5)
  const name = page.getByLabel('New name')
  await page.keyboard.press('F2')
  await expect(name).toHaveValue('users ')
  await page.keyboard.press('Enter')
  await expect(name).toBeHidden()
  await page.keyboard.press('F2')
  await name.fill(' people')
  await page.keyboard.press('Enter')
  await expect(editor.locator('.cm-line').first()).toHaveText("go(' people ')")
  const renames = told().filter(({ method }) => method === 'textDocument/rename')
  expect(renames.map(({ params }) => params.newName)).toEqual([' people'])
})

test('takes a new name back everywhere, but not where something changed since', async ({ hearthside }) => {
  const { bar, editor, goTo, onDisk, open, page, panel } = await setUp(hearthside)
  hearthside.write('cart.ts', 'price in cart\n')
  hearthside.write('late.ts', 'price is late\n')
  for (const path of ['cart.ts', 'late.ts']) utimesSync(join(hearthside.project, path), 1, 1)
  await open('price.ts')
  await expect(bar).toHaveText('TypeScript')
  const rename = async () => {
    await goTo(1, 5)
    await page.keyboard.press('F2')
    await page.keyboard.type('cost')
    await page.keyboard.press('Enter')
    await expect(panel.getByRole('region', { name: 'Found' }).getByRole('status')).toHaveText(
      'Renamed to cost: 5 lines in 4 files',
    )
  }
  await rename()
  expect(onDisk('price.ts')).toBe('def cost\nuse cost\n')
  hearthside.write('late.ts', 'cost is later\n')
  await panel.getByRole('button', { name: 'Undo', exact: true }).click()
  const outcome = panel.getByRole('region', { name: 'Replaced' })
  await expect(outcome.getByRole('status')).toHaveText('Put back 5 in 3 files')
  await expect(outcome.getByRole('alert')).toHaveText('Left as they were: late.ts')
  await expect(editor.locator('.cm-line')).toHaveText(['def price', 'use price', ''])
  expect(onDisk('price.ts')).toBe('def price\nuse price\n')
  expect(onDisk('total.ts')).toContain('price and price')
  expect(onDisk('cart.ts')).toBe('price in cart\n')
  expect(onDisk('late.ts')).toBe('cost is later\n')
})

test('a file that gets another name takes its imports along, and back', async ({ hearthside }) => {
  const { bar, editor, onDisk, open, page, panel } = await setUp(hearthside)
  hearthside.write('cart.ts', 'from ./price\n')
  hearthside.write('shop.ts', 'from ./price\n')
  for (const path of ['cart.ts', 'shop.ts']) utimesSync(join(hearthside.project, path), 1, 1)
  await open('cart.ts')
  await expect(bar).toHaveText('TypeScript')
  await editor.click()
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('unsaved')
  await hearthside.app.evaluate(({ Menu }) => {
    Menu.prototype.popup = function () {
      this.items.find(({ label }) => label.startsWith('Rename'))?.click()
    }
  })
  await panel.getByRole('treeitem', { name: 'price.ts' }).click({ button: 'right' })
  await panel.getByLabel('New name').fill('cost.ts')
  await page.keyboard.press('Enter')
  const found = panel.getByRole('region', { name: 'Found' })
  await expect(found.getByRole('status')).toHaveText('Renamed to cost.ts: 2 lines in 2 files')
  // The tree had the focus, and gets it back with the list gone.
  await expect(found.getByRole('button', { name: 'Close the list' })).toBeFocused()
  expect(onDisk('cost.ts')).toBe('def price\nuse price\n')
  expect(onDisk('shop.ts')).toBe('from ./cost\n')
  await expect(editor.locator('.cm-line')).toHaveText(['from ./cost', 'unsaved'])
  expect(onDisk('cart.ts')).toBe('from ./price\n')

  await found.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(panel.getByRole('treeitem', { name: 'price.ts' })).toBeVisible()
  await expect(panel.getByRole('treeitem', { name: 'cost.ts' })).toBeHidden()
  await expect(panel.getByRole('tree')).toBeFocused()
  await expect(editor.locator('.cm-line')).toHaveText(['from ./price', 'unsaved'])
  expect(onDisk('shop.ts')).toBe('from ./price\n')
})

test('a file shows its new name while its imports are looked for', async ({ hearthside }) => {
  const { bar, open, page, panel } = await setUp(hearthside)
  for (const path of ['cart.ts', 'late.ts', 'shop.ts']) {
    hearthside.write(path, 'from ./price\n')
    utimesSync(join(hearthside.project, path), 1, 1)
  }
  await open('cart.ts')
  await expect(bar).toHaveText('TypeScript')
  const hold = join(hearthside.project, '..', 'typescript-language-server.log.hold')
  writeFileSync(hold, '')
  const tree = panel.getByRole('tree')
  await tree.focus()
  await page.keyboard.type('price')
  await page.keyboard.press('F2')
  await panel.getByLabel('New name').fill('cost.ts')
  await page.keyboard.press('Enter')
  // It has its new name at once, and no other until that is done.
  await expect(tree.getByRole('treeitem', { name: 'cost.ts' })).toHaveAttribute('aria-busy', 'true')
  await expect(tree).toBeFocused()
  await page.keyboard.press('F2')
  await expect(panel.getByLabel('New name')).toBeHidden()

  rmSync(hold)
  await expect(panel.getByRole('region', { name: 'Found' }).getByRole('status')).toHaveText(
    'Renamed to cost.ts: 3 lines in 3 files',
  )
})

test('a file is moved without the imports in files that changed meanwhile', async ({ hearthside }) => {
  const { bar, editor, onDisk, open, page, panel } = await setUp(hearthside)
  for (const path of ['cart.ts', 'late.ts', 'shop.ts']) {
    hearthside.write(path, 'from ./price\n')
    utimesSync(join(hearthside.project, path), 1, 1)
  }
  await open('cart.ts')
  await expect(bar).toHaveText('TypeScript')
  const hold = join(hearthside.project, '..', 'typescript-language-server.log.hold')
  writeFileSync(hold, '')
  const tree = panel.getByRole('tree')
  await tree.focus()
  await page.keyboard.type('price')
  await page.keyboard.press('F2')
  await panel.getByLabel('New name').fill('cost.ts')
  await page.keyboard.press('Enter')
  await expect(tree.getByRole('treeitem', { name: 'cost.ts' })).toBeVisible()
  await editor.click()
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('unsaved')
  hearthside.write('late.ts', 'late from ./price\n')
  rmSync(hold)
  const found = panel.getByRole('region', { name: 'Found' })
  await expect(found.getByRole('status')).toHaveText('Renamed to cost.ts: 1 line in 1 file')
  await expect(found.getByRole('alert')).toHaveText('Left as they were: cart.ts and 1 more')
  await expect(found.getByRole('alert')).toHaveAttribute(
    'title',
    'cart.ts changed meanwhile.\nlate.ts has just changed, so it was left as it is.',
  )
  expect(onDisk('shop.ts')).toBe('from ./cost\n')
  expect(onDisk('late.ts')).toBe('late from ./price\n')
  await expect(editor.locator('.cm-line')).toHaveText(['from ./price', 'unsaved'])

  await found.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(tree.getByRole('treeitem', { name: 'price.ts' })).toBeVisible()
  await expect(tree.getByRole('treeitem', { name: 'cost.ts' })).toBeHidden()
  // The imports come after the file itself.
  await expect.poll(() => onDisk('shop.ts')).toBe('from ./price\n')
})

test('says below the title that a list may be incomplete', async ({ hearthside }) => {
  const { bar, goTo, open, page, panel } = await setUp(hearthside)
  hearthside.write('tsconfig.json', '{}')
  hearthside.write('web/tsconfig.json', '{}')
  hearthside.write('sale.ts', 'export { price as cost }\n')
  await open('price.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(1, 5)
  await page.keyboard.press('Shift+F12')
  const found = panel.getByRole('region', { name: 'Found' })
  await expect(found.getByRole('status')).toHaveText('price: 4 lines in 3 files')
  await expect(found.getByRole('alert')).toHaveText('May be incomplete')
})

test('a new name in files that are saved, but not in packages', async ({ hearthside }) => {
  const { bar, editor, goTo, onDisk, open, page, panel } = await setUp(hearthside)
  hearthside.write('node_modules/shop/index.ts', 'def shop  \n')
  await open('price.ts')
  await expect(bar).toHaveText('TypeScript')
  await goTo(1, 5)
  await page.keyboard.press('F2')
  await page.keyboard.type('cost')
  await page.keyboard.press('Enter')
  await expect.poll(() => onDisk('price.ts')).toBe('def cost\nuse cost\n')
  await expect.poll(() => onDisk('total.ts')).toContain('cost and cost')
  await expect(panel.getByRole('tab', { name: 'price.ts' })).not.toContainText('nsaved')

  await panel.getByRole('button', { name: 'Close the list' }).click()
  await open('node_modules')
  await open('shop')
  await open('index.ts')
  await expect(bar).toContainText('Read-only')
  await editor.click()
  await page.keyboard.type('X')
  await page.keyboard.press('Shift+Alt+KeyF')
  await expect(bar.getByRole('status')).toHaveText('This file is read-only.')
  expect(await editor.locator('.cm-line').first().textContent()).toBe('def shop  ')
})

test('formats, and fixes', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page } = await setUp(hearthside)
  hearthside.write('fix.ts', 'BAD   \nfine')
  await open('fix.ts')
  await expect(bar).toContainText('1 problem')
  await goTo(1, 1)
  await page.keyboard.press('Meta+.')
  await page.getByRole('option', { name: 'Make it GOOD' }).click()
  await expect(editor.locator('.cm-line').first()).toHaveText('GOOD   ', { useInnerText: true })
  await expect(bar).not.toContainText('problem')
  await editor.click()
  await page.keyboard.press('Shift+Alt+KeyF')
  await expect
    .poll(() =>
      editor
        .locator('.cm-line')
        .first()
        .evaluate((line) => line.textContent),
    )
    .toBe('GOOD')
  await page.keyboard.press('Shift+Alt+KeyF')
  await expect(bar.getByRole('status')).toHaveText('Nothing to format.')
})

test('formats when it saves, once that is on', async ({ hearthside }) => {
  const { bar, editor, onDisk, open, page } = await setUp(hearthside)
  installLanguageServer(hearthside.project, { command: 'biome' })
  hearthside.write('tidy.ts', 'one\n')
  await open('tidy.ts')
  await expect(bar).toHaveText('TypeScriptBiome')
  await editor.locator('.cm-line').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type('   ')
  await page.keyboard.press('Meta+s')
  await expect.poll(() => onDisk('tidy.ts')).toBe('one   \n')

  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Format on save')
  await page.keyboard.press('Enter')
  await expect(bar.getByRole('status')).toContainText('formatted when you save')
  await editor.locator('.cm-line').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type('two  ')
  await page.keyboard.press('Meta+s')
  let isSlow = false
  await expect
    .poll(
      async () => {
        // On a busy Mac formatting can take too long, which it says once.
        isSlow ||= (await bar.getByRole('status').textContent())?.includes('It took too long.') === true
        if (isSlow && onDisk('tidy.ts') !== 'one   two\n') {
          await page.keyboard.type(' ')
          await page.keyboard.press('Meta+s')
        }
        return onDisk('tidy.ts')
      },
      { intervals: [500, 3_000] },
    )
    .toBe('one   two\n')
})

test('formats a file that is saved by closing it or by a test run', async ({ hearthside }) => {
  const { editor, onDisk, open, page, panel } = await setUp(hearthside)
  const prettier = join(hearthside.project, 'node_modules/.bin/prettier')
  hearthside.write('package.json', '{ "devDependencies": { "prettier": "3", "vitest": "1" } }')
  writeFileSync(prettier, `#!/bin/sh\nsed -e 's/  */ /g'\n`, { mode: 0o755 })
  writeFileSync(join(hearthside.project, 'node_modules/.bin/vitest'), '#!/bin/sh\necho ran\n', { mode: 0o755 })
  hearthside.write('cart.test.ts', "it('adds', () => {})\n")
  await open('cart.test.ts')
  await editor.click()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Format on save')
  await page.keyboard.press('Enter')
  await editor.click()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('// one   two\n')
  await panel.getByTitle('Run this test').click()
  await expect(page.locator('.xterm-rows')).toContainText('ran')
  expect(onDisk('cart.test.ts')).toBe("// one two\nit('adds', () => {})\n")

  // The left half still formats after the right one, with the same file, is gone.
  await page.keyboard.press('Meta+Backslash')
  await expect(editor).toHaveCount(2)
  await page.keyboard.press('Meta+Alt+w')
  await expect(editor).toHaveCount(1)
  await editor.click()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('// three   four\n')
  await hearthside.answer(0)
  await page.keyboard.press('Meta+Alt+w')
  await hearthside.asked()
  await expect(panel.getByRole('tab', { name: /cart/ })).toBeHidden()
  expect(onDisk('cart.test.ts')).toBe("// three four\n// one two\nit('adds', () => {})\n")
})

test('formats with the project’s Prettier, and says once why it couldn’t', async ({ hearthside }) => {
  const { editor, onDisk, open, page, panel } = await setUp(hearthside)
  const bar = panel.getByRole('region', { name: 'Language' })
  const prettier = join(hearthside.project, 'node_modules/.bin/prettier')
  hearthside.write('package.json', '{ "devDependencies": { "prettier": "3" } }')
  const script = (body: string) => writeFileSync(prettier, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  script(`sed -e 's/  */ /g'`)
  hearthside.write('tidy.css', 'a   {}\nb {}\nc   {}\n')
  await open('tidy.css')
  await editor.locator('.cm-line').nth(1).click()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Format on save')
  await page.keyboard.press('Enter')
  await editor.locator('.cm-line').nth(1).click()
  await page.keyboard.press('Home')
  await page.keyboard.type('b1,  ')
  await page.keyboard.press('Meta+s')
  await expect.poll(() => onDisk('tidy.css')).toBe('a {}\nb1, b {}\nc {}\n')
  // The cursor is where it was.
  await page.keyboard.type('b2, ')
  await expect(editor.locator('.cm-line').nth(1)).toHaveText('b1, b2, b {}')

  script('echo "[error] no idea" >&2; exit 2')
  await page.keyboard.press('Meta+s')
  await expect(bar.getByRole('status')).toHaveText('Saved, but not formatted. Prettier: no idea')
  expect(onDisk('tidy.css')).toBe('a {}\nb1, b2, b {}\nc {}\n')
})

test('formats with Prettier when TypeScript ended, and says when it takes too long', async ({ hearthside }) => {
  const { bar, editor, onDisk, open, page } = await setUp(hearthside)
  const prettier = join(hearthside.project, 'node_modules/.bin/prettier')
  hearthside.write('package.json', '{ "devDependencies": { "prettier": "3" } }')
  const script = (body: string) => writeFileSync(prettier, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  script(`sed -e 's/  */ /g'`)
  hearthside.write('tidy.ts', 'one   two\n')
  await open('tidy.ts')
  await expect(bar).toHaveText('TypeScript')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Format on save')
  await page.keyboard.press('Enter')
  await editor.locator('.cm-line').first().click()
  await page.keyboard.press('Home')
  await page.keyboard.type('CRASH ')
  await expect(bar).toContainText('TypeScript failed')
  await page.keyboard.press('Meta+s')
  await expect.poll(() => onDisk('tidy.ts')).toBe('CRASH one two\n')

  script('sleep 30')
  await page.keyboard.type('and  ')
  await page.keyboard.press('Meta+s')
  await expect(bar.getByRole('status')).toHaveText('Saved, but not formatted. It took too long.')
  expect(onDisk('tidy.ts')).toBe('CRASH and  one two\n')
})

test('leaves a file alone that changed while its fixes were listed', async ({ hearthside }) => {
  const { bar, editor, goTo, onDisk, open, page } = await setUp(hearthside)
  hearthside.write('fix.ts', 'BAD\nfine\n')
  await open('fix.ts')
  await expect(bar).toContainText('1 problem')
  await goTo(1, 1)
  await page.keyboard.press('Meta+.')
  const fix = page.getByRole('option', { name: 'Make it GOOD' })
  await expect(fix).toBeVisible()
  hearthside.write('fix.ts', 'import agent\nBAD\nfine\n')
  await expect(editor.locator('.cm-line').first()).toHaveText('import agent')
  await fix.click()
  await expect(bar.getByRole('status')).toHaveText('fix.ts has changed, so nothing was done. Try again.')
  await expect(editor.locator('.cm-line')).toHaveText(['import agent', 'BAD', 'fine', ''])
  expect(onDisk('fix.ts')).toBe('import agent\nBAD\nfine\n')
})

test('says why a server ended, and starts it again', async ({ hearthside }) => {
  const { bar, goTo, open, page } = await setUp(hearthside)
  await open('total.ts')
  await expect(bar).toContainText('2 problems')
  await goTo(1, 0)
  await page.keyboard.type('CRASH')
  await expect(bar).toContainText('failed: out of ideas')
  await page.keyboard.press('Meta+z')
  await bar.getByRole('button', { name: 'Restart language servers' }).click()
  await expect(bar).toContainText('2 problems')
  await expect(bar).not.toContainText('failed')
})

test('lists fixes once when both halves show the file', async ({ hearthside }) => {
  const { bar, editor, goTo, open, page } = await setUp(hearthside)
  hearthside.write('fix.ts', 'BAD\nfine\n')
  await open('fix.ts')
  await expect(bar).toContainText('1 problem')
  await goTo(1, 1)
  await page.keyboard.press('Meta+\\')
  await expect(editor).toHaveCount(2)
  await expect(editor.nth(1)).toBeFocused()
  await editor.nth(1).locator('.cm-line').first().click()
  await page.keyboard.press('Meta+.')
  await expect(page.getByRole('option', { name: 'Make it GOOD' }).first()).toBeVisible()
  await expect(page.locator('dialog')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)
  await expect(editor.nth(1)).toBeFocused()
})
