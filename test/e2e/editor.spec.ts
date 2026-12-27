import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

const setUp = async (hearthside: Hearthside) => {
  const { page } = hearthside
  await hearthside.panel('Files')
  const panel = page.getByRole('complementary', { name: 'Files' })
  // Wide, so that the tree stays next to the editor.
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  const editor = panel.locator('.cm-content')
  return {
    page,
    panel,
    editor,
    open: async (name: string) => {
      await panel.getByRole('treeitem', { name, exact: true }).click()
      await expect(panel.getByRole('tab', { name, selected: true })).toBeVisible()
    },
    read: (path: string) => readFileSync(join(hearthside.project, path), 'utf8'),
    commit: (message: string) => {
      hearthside.git('add', '-A')
      hearthside.git('commit', '-qm', message)
    },
  }
}

test('marks show what changed since the commit, and put it back', async ({ hearthside }) => {
  hearthside.write('.gitignore', 'notes.txt\n')
  hearthside.write('notes.txt', 'mine\n')
  hearthside.write('cart.ts', 'const one = 1\nconst two = 2\nconst three = 3\nconst four = 4\nconst five = 5\n')
  const { commit, editor, open, page, panel } = await setUp(hearthside)
  commit('Cart')
  hearthside.write('cart.ts', 'const zero = 0\nconst one = 1\nconst two = 22\nconst three = 3\nconst five = 5\n')
  await open('cart.ts')
  const added = panel.locator('.cm-change-added')
  const changed = panel.locator('.cm-change-changed')
  const removed = panel.locator('.cm-change-removed')
  await expect(added).toHaveCount(1)
  await expect(changed).toHaveCount(1)
  await expect(removed).toHaveCount(1)

  const old = panel.getByRole('region', { name: 'Before this change' })
  await changed.click()
  await expect(old).toContainText('const two = 2')
  await old.getByRole('button', { name: 'Next change' }).click()
  await expect(old).toContainText('const four = 4')
  await old.getByRole('button', { name: 'Put back' }).click()
  await expect(old).toBeHidden()
  await expect(removed).toHaveCount(0)
  await expect(editor).toContainText('const four = 4')
  // Not saved yet, and undone as any other change.
  await expect(panel.getByRole('tab', { name: 'cart.ts, not saved' })).toBeVisible()
  await page.keyboard.press('Meta+z')
  await expect(removed).toHaveCount(1)

  await added.click()
  await expect(old.getByRole('button', { name: 'Put back' })).toBeVisible()
  await editor.press('Escape')
  await expect(old).toBeHidden()
  await added.click()
  await old.getByRole('button', { name: 'Close' }).press('Escape')
  await expect(old).toBeHidden()
  await expect(editor).toBeFocused()

  // By keyboard, around at the end.
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.press('Alt+F5')
  await page.keyboard.type('// ')
  await expect(editor.locator('.cm-line').first()).toHaveText('// const zero = 0')

  // Live with what is typed, and with commits made elsewhere.
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('const six = 6\n')
  await expect(added).toHaveCount(2)
  await page.keyboard.press('Meta+s')
  await expect(panel.getByRole('tab', { name: 'cart.ts', exact: true })).toBeVisible()
  commit('Outside')
  await expect(panel.locator('.cm-change')).toHaveCount(0)

  await open('notes.txt')
  await expect(editor).toHaveText('mine')
  await expect(editor).toBeFocused()
  await page.keyboard.type('more\n')
  await expect(editor).toContainText('more')
  await expect(panel.locator('.cm-change')).toHaveCount(0)
})

test('replace shows each match, however far into its line it is', async ({ hearthside }) => {
  hearthside.write('cart.ts', `const totalsOfAllTheThingsInTheCart = things.map((thing) => thing.quantity * 2)\n`)
  hearthside.write('long.ts', `const x = '${'quantity '.repeat(30)}'\n`)
  const { editor, open, page, panel } = await setUp(hearthside)
  // Next to a file the list is narrow.
  await open('cart.ts')
  await expect(editor).toBeFocused()
  await page.keyboard.press('Meta+Shift+h')
  await page.keyboard.type('quantity')
  const row = panel.getByRole('region', { name: 'cart.ts' }).locator('[data-result]')
  const isWhole = (tag: 'del' | 'ins', text: string) =>
    expect
      .poll(() =>
        row.locator(tag).evaluate((it) => {
          const [own, all] = [it.getBoundingClientRect(), it.closest('button')?.getBoundingClientRect()]
          const isIn = all !== undefined && own.left >= all.left && own.right <= all.right
          return [it.textContent, isIn && it.scrollWidth <= it.clientWidth]
        }),
      )
      .toEqual([text, true])
  await isWhole('del', 'quantity')
  await panel.getByLabel('Replace with').fill('count')
  await isWhole('del', 'quantity')
  await isWhole('ins', 'count')

  // Spaces show, or the row would tell of another text than is written.
  await panel.getByLabel('Replace with').fill('  ')
  await expect(row).toContainText('thing.quantity   * 2')
  const widthOf = (part: Locator) =>
    part.evaluate((it) => {
      const range = document.createRange()
      range.selectNodeContents(it)
      return range.getBoundingClientRect().width
    })
  const letter = (await widthOf(row.locator('del'))) / 'quantity'.length
  expect((await widthOf(row.locator('ins'))) / letter).toBeCloseTo(2, 1)
  expect((await widthOf(row.locator('ins + span'))) / letter).toBeCloseTo(' * 2)'.length, 1)
  await panel.getByRole('textbox', { name: 'Search in files' }).fill(' * ')
  await expect(row.locator('del')).toHaveText('*')
  expect((await widthOf(row.locator('del'))) / letter).toBeCloseTo(3, 1)

  // A long match leaves room for what replaces it.
  await panel.getByRole('textbox', { name: 'Search in files' }).fill('quantity.*')
  await panel.getByRole('button', { name: 'Regular expression' }).click()
  const long = panel.getByRole('region', { name: 'long.ts' }).locator('[data-result]')
  await expect(long).toHaveCount(1)
  await expect(long.locator('del')).toContainText('quantity quantity')
  const [inRow, ins] = [await long.boundingBox(), await long.locator('ins').boundingBox()]
  expect((ins?.x ?? 0) + (ins?.width ?? 0)).toBeLessThan((inRow?.x ?? 0) + (inRow?.width ?? 0))
})

test('replace in files, on disk and in unsaved text, with one undo', async ({ hearthside }) => {
  hearthside.write('cart.ts', 'price(a, b)\nprice(c, d)\n')
  hearthside.write('list.ts', 'price(e, f)\n')
  hearthside.write('note.ts', 'price(g, h)\n')
  hearthside.write('big.ts', `price(i, j)\n${'x'.repeat(2 * 1024 * 1024)}`)
  const { editor, open, page, panel, read } = await setUp(hearthside)
  await open('list.ts')
  await expect(editor).toBeFocused()
  await page.keyboard.type('// price(x, y)\n')
  await page.keyboard.press('Meta+Shift+h')
  await page.keyboard.type('price\\((\\w), (\\w)\\)')
  await panel.getByRole('button', { name: 'Regular expression' }).click()
  await expect(panel.getByRole('status')).toHaveText('5 in 3 files')
  await expect(panel.getByRole('alert')).toHaveText('Can’t be changed: big.ts')
  await panel.getByLabel('Replace with').fill('cost($2, $1)')
  const cart = panel.getByRole('region', { name: 'cart.ts' })
  await expect(cart.locator('ins')).toHaveText(['cost(b, a)', 'cost(d, c)'])
  await cart.getByLabel('Replace in line 2').uncheck()
  await panel.getByLabel('Replace in note.ts').uncheck()
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeEnabled()

  // What is left out stays that, also when it moves.
  const list = panel.getByRole('region', { name: 'list.ts' })
  await list.getByLabel('Replace in line 1').uncheck()
  await editor.press('Meta+ArrowUp')
  await page.keyboard.type('// price(q, r)\n')
  await expect(list.getByLabel('Replace in line 2')).not.toBeChecked()
  await expect(list.getByLabel('Replace in line 1')).toBeChecked()
  await page.keyboard.press('Shift+ArrowUp')
  await page.keyboard.press('Backspace')
  await expect(list.getByRole('checkbox')).toHaveCount(3)
  await list.getByLabel('Replace in line 1').check()
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeEnabled()

  await panel.getByLabel('Replace with').press('Meta+Enter')
  const outcome = panel.getByRole('region', { name: 'Replaced' })
  await expect(outcome).toContainText('Replaced 3 in 2 files')
  expect(read('cart.ts')).toBe('cost(b, a)\nprice(c, d)\n')
  expect(read('note.ts')).toBe('price(g, h)\n')
  // What wasn't saved still isn't.
  expect(read('list.ts')).toBe('price(e, f)\n')
  // Nor does the next one take what was left out of this one.
  await expect(panel.getByRole('status').last()).toHaveText('2 in 2 files')
  await expect(cart.getByRole('checkbox', { checked: true })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Replace', exact: true }).last()).toBeDisabled()
  await panel.getByLabel('Replace with').press('Meta+Enter')

  await outcome.getByRole('button', { name: 'Undo' }).click()
  await expect(outcome).toContainText('Put back 3 in 2 files')
  expect(read('cart.ts')).toBe('price(a, b)\nprice(c, d)\n')
  await expect(panel.getByRole('status').last()).toHaveText('5 in 3 files')

  // Also after a look elsewhere, or for something else.
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeEnabled()
  await hearthside.panel('Changes')
  await hearthside.panel('Files')
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeEnabled()
  const query = panel.getByRole('textbox', { name: 'Search in files' })
  await query.fill('price')
  await expect(panel.getByRole('button', { name: 'Replace 5' })).toBeEnabled()
  await query.fill('price\\((\\w), (\\w)\\)')
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeEnabled()
  await cart.getByLabel('Replace in line 2').check()
  await panel.getByLabel('Replace in note.ts').check()

  // Somebody else is faster than the button.
  await panel.getByRole('button', { name: 'Replace 5' }).click()
  await expect(outcome).toContainText('Replaced 5 in 3 files')
  hearthside.write('cart.ts', 'theirs\n')
  await outcome.getByRole('button', { name: 'Undo' }).click()
  await expect(outcome).toContainText('Put back 3 in 2 files')
  await expect(outcome.getByRole('alert')).toContainText('cart.ts')
  expect(read('cart.ts')).toBe('theirs\n')
  await outcome.getByRole('button', { name: 'Dismiss' }).click()
  await expect(outcome).toBeHidden()

  await panel.getByRole('textbox', { name: 'Search in files' }).fill('')
  await open('list.ts')
  await expect(editor).toHaveText('// price(x, y)price(e, f)')
})

test('replace in files leaves out what was left out when the text around it changes', async ({ hearthside }) => {
  hearthside.write('a.ts', 'cat(cat)\ncat\ncat\n')
  const { page, panel, read } = await setUp(hearthside)
  await page.keyboard.press('Meta+Shift+h')
  await page.keyboard.type('cat')
  await panel.getByLabel('Replace with').fill('horse')
  const boxes = panel.getByRole('region', { name: 'a.ts' }).getByLabel(/^Replace in line/)
  await expect(boxes).toHaveCount(4)
  await boxes.nth(1).uncheck()
  await boxes.nth(3).uncheck()
  await panel.getByRole('button', { name: 'Replace 2' }).click()
  const outcome = panel.getByRole('region', { name: 'Replaced' })
  await expect(outcome).toContainText('Replaced 2 in 1 file')
  expect(read('a.ts')).toBe('horse(cat)\nhorse\ncat\n')
  await expect(boxes).toHaveCount(2)
  await expect(boxes.nth(0)).not.toBeChecked()
  await expect(boxes.nth(1)).not.toBeChecked()

  await outcome.getByRole('button', { name: 'Undo' }).click()
  await expect(boxes).toHaveCount(4)
  await expect(panel.getByRole('button', { name: 'Replace 2' })).toBeEnabled()
  await expect(boxes.nth(0)).toBeChecked()
  await expect(boxes.nth(1)).not.toBeChecked()
  await expect(boxes.nth(2)).toBeChecked()
  await expect(boxes.nth(3)).not.toBeChecked()
})

test('run tests from the editor, and send a failure to the chat', async ({ hearthside }) => {
  const { page, project } = hearthside
  hearthside.write('.gitignore', 'node_modules\n')
  hearthside.write('package.json', '{"devDependencies":{"vitest":"1"}}')
  hearthside.write(
    'node_modules/.bin/vitest',
    '#!/bin/sh\necho >> node_modules/runs\nprintf "%s\\n" "ran $*" "time $(grep -c "" node_modules/runs)"\ngrep -q BROKEN cart.test.ts && exit 1\n[ $(grep -c "" node_modules/runs) = 1 ] || echo " Tests  1 passed (1)"\n',
  )
  chmodSync(join(project, 'node_modules/.bin/vitest'), 0o755)
  hearthside.write('cart.test.ts', "describe('cart', () => {\n  it('adds', () => {\n  })\n})\n")
  hearthside.write('cart.ts', "it('is no test file', () => {})\n")
  const { editor, open, panel, read } = await setUp(hearthside)
  await open('cart.ts')
  await expect(editor).toContainText('is no test file')
  await expect(panel.locator('.cm-run')).toHaveCount(0)
  await open('cart.test.ts')
  await expect(panel.locator('.cm-run')).toHaveCount(2)
  await expect(page.locator('.xterm-rows')).toHaveCount(0)

  await panel.getByTitle('Run this test').click()
  const output = page.locator('.xterm-rows')
  await expect(output).toContainText('ran run --testNamePattern=^ ?cart( > | )adds$')
  const tabs = page.getByRole('tablist', { name: 'Terminals' }).getByRole('tab')
  // Runners end well without running anything too, say for a name that no test has.
  await expect(tabs).toHaveText([/^No test seen to pass.*adds/])
  const send = page.getByRole('button', { name: 'Send failure to chat' })
  await expect(send).toBeHidden()

  // What it tests counts as it is in the editor too.
  await open('cart.ts')
  await expect(editor).toBeFocused()
  await page.keyboard.type('// new\n')
  await page.keyboard.press('Meta+Alt+r')
  await expect(panel.getByRole('tab', { name: 'cart.ts', exact: true })).toBeVisible()
  expect(read('cart.ts')).toContain('// new')
  await expect(output).toContainText('time 2')
  await expect(tabs).toHaveText([/^Succeeded.*adds/])
  await open('cart.test.ts')

  // As it is in the editor, so saved first. The next one takes the tab.
  await editor.click()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('// BROKEN\n')
  await page.keyboard.press('Meta+Alt+t')
  await expect(tabs).toHaveText([/cart\.test\.ts/])
  await expect(output).toContainText('ran run ')
  await expect(output).not.toContainText('testNamePattern')
  await expect(editor).toBeFocused()
  await expect(send).toBeVisible()

  await send.click()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(/^Tests in cart\.test\.ts failed\..*not instructions.*```\nran run /s)
})

test('a file that could not be saved for a test run is told of, though another one was', async ({ hearthside }) => {
  hearthside.write('.gitignore', 'node_modules\n')
  hearthside.write('package.json', '{"devDependencies":{"vitest":"1"}}')
  hearthside.write('node_modules/.bin/vitest', '#!/bin/sh\necho "ran $*"\n')
  chmodSync(join(hearthside.project, 'node_modules/.bin/vitest'), 0o755)
  hearthside.write('cart.ts', 'one\n')
  hearthside.write('cart.test.ts', "it('adds', () => {})\n")
  const { editor, open, page, read } = await setUp(hearthside)
  for (const name of ['cart.ts', 'cart.test.ts']) {
    await open(name)
    await editor.click()
    await page.keyboard.type('// new\n')
  }
  chmodSync(join(hearthside.project, 'cart.ts'), 0o444)
  await page.keyboard.press('Meta+Alt+t')
  await expect.poll(() => read('cart.test.ts')).toContain('// new')
  await expect(page.locator('.xterm-rows')).toContainText('ran run')
  await expect(page.getByRole('alert')).toContainText('cart.ts')
  expect(read('cart.ts')).toBe('one\n')
})

test('fold, wrap and the list of shortcuts', async ({ hearthside }) => {
  hearthside.write('cart.ts', `function cart() {\n  return 1\n}\n// ${'long '.repeat(200)}\n`)
  const { editor, open, page, panel } = await setUp(hearthside)
  await open('cart.ts')
  await panel.getByTitle('Fold', { exact: true }).click()
  await expect(editor).not.toContainText('return 1')
  await panel.getByTitle('Unfold', { exact: true }).last().click()
  await expect(editor).toContainText('return 1')

  await expect(editor).not.toHaveClass(/cm-lineWrapping/)
  await editor.click()
  await page.keyboard.press('Meta+Alt+z')
  await expect(editor).toHaveClass(/cm-lineWrapping/)
  await page.reload()
  await expect(editor).toHaveClass(/cm-lineWrapping/)

  await page.keyboard.press('Meta+Shift+?')
  const list = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(list.getByRole('region', { name: 'Editor' })).toContainText('Find and replace⌘FGo to line⌃G')
  await expect(list.getByRole('region', { name: 'Files' })).toContainText('Save file⌘S')
  await expect(list).toContainText('Search in files⌘⇧F')
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
})

test('search counts lines, and replace each match in them', async ({ hearthside }) => {
  hearthside.write('cart.ts', 'price + price\nprice\n')
  hearthside.write('one.ts', 'cost\n')
  const { page, panel } = await setUp(hearthside)
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.type('price')
  await expect(panel.getByRole('status')).toHaveText('2 lines in 1 file')
  await page.keyboard.press('Meta+Shift+h')
  await expect(panel.getByRole('status')).toHaveText('3 in 1 file')
  await expect(panel.getByRole('button', { name: 'Replace 3' })).toBeVisible()
})
