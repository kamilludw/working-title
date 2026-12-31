import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { contrastOf, expect, type Hearthside, test, withBreakableGit, withHeldGit } from './harness.ts'

const file = (page: Page, name: string) => page.getByRole('button', { name, expanded: false })
const lines = (count: number, change: (line: number) => string = String) =>
  `${Array.from({ length: count }, (_, index) => change(index + 1)).join('\n')}\n`
const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
/** With something of every kind to see. */
const prepare = (hearthside: Hearthside) => {
  hearthside.write(
    'src/cart.ts',
    lines(60, (n) => `export const price${n} = ${n} // cents`),
  )
  hearthside.write('old.txt', 'old\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Second')
  hearthside.write(
    'src/cart.ts',
    lines(60, (n) =>
      n === 30 ? 'export const total = (all: number[]) => all.length' : `export const price${n} = ${n} // cents`,
    ),
  )
  hearthside.write('src/new/basket.ts', 'export class Basket {\n  items = ["milk"]\n}\n')
  rmSync(join(hearthside.project, 'old.txt'))
}

test('review the changes, comment on them and hand that to the chat', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel).toContainText('main')
  await expect(panel.getByRole('listitem')).toHaveCount(3)
  await expect(panel).toContainText('3 files+4−2')
  await file(page, 'cart.ts').click()
  const diff = panel.getByLabel('Diff of src/cart.ts')
  await expect(diff).toContainText('export const total')
  await expect(diff).toContainText('26 unchanged lines')
  await expect(diff.locator('.cm-deletedChunk')).toContainText('price30')
  await file(page, 'basket.ts').click()
  await expect(panel.getByLabel('Diff of src/new/basket.ts')).toContainText('milk')

  // On the line whose number is clicked.
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^30$/ }).click()
  await page.keyboard.type('Add them up')
  // On the selected lines, with the keyboard.
  await panel.getByLabel('Diff of src/new/basket.ts').getByText('milk').click()
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Start empty')
  await expect(panel).toContainText('2 comments')

  // The agent moves the line. What was open stays open, and the comment follows.
  hearthside.write(
    'src/cart.ts',
    `// Prices\n${lines(60, (n) => (n === 30 ? 'export const total = (all: number[]) => all.length' : `export const price${n} = ${n} // cents`))}`,
  )
  await expect(diff).toContainText('// Prices')
  await hearthside.panel('Changes')
  await expect(panel).toBeHidden()
  await hearthside.panel('Changes')
  await expect(panel.getByRole('textbox', { name: 'Comment', exact: true })).toHaveCount(2)
  await page.emulateMedia({ colorScheme: 'dark' })
  await panel.getByRole('button', { name: 'Send to chat' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    [
      'Review comments:',
      '- src/cart.ts:31',
      '  > export const total = (all: number[]) => all.length',
      '  Add them up',
      '- src/new/basket.ts:2-3',
      '  >   items = ["milk"]',
      '  > }',
      '  Start empty',
      '',
      '',
    ].join('\n'),
  )
})

test('a comment whose lines were changed says so', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'cart.ts').click()
  const diff = panel.getByLabel('Diff of src/cart.ts')
  const cart = readFileSync(join(hearthside.project, 'src/cart.ts'), 'utf8')
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^30$/ }).click()
  await page.keyboard.type('Add them up')

  hearthside.write('src/cart.ts', cart.replace('export const total', 'export const sum'))
  await expect(diff).toContainText('These lines have changed since:export const total')
  await expect(diff).toContainText('26 unchanged lines')
  // Opened again it is above the first line, not at one that it isn't about.
  await page.getByRole('button', { name: 'cart.ts', expanded: true }).click()
  await file(page, 'cart.ts').click()
  const [box, first] = [diff.getByText('These lines have changed since'), diff.getByText('26 unchanged lines')]
  expect((await box.boundingBox())?.y).toBeLessThan((await first.boundingBox())?.y ?? 0)
  await panel.getByRole('button', { name: '1 comment' }).last().click()
  await expect(panel.getByRole('list', { name: 'Comments' })).toContainText('cart.ts (was line 30, changed since)')

  hearthside.write('src/cart.ts', `// Prices\n${cart}`)
  await expect(diff).not.toContainText('These lines have changed since')
  await expect(panel.getByRole('list', { name: 'Comments' })).toContainText('cart.ts:31')
})

test('a comment stays in view while its lines are changed', async ({ hearthside }) => {
  const { page } = hearthside
  const long = (every10th: string, middle: string) =>
    lines(400, (n) => (n >= 198 && n <= 202 ? `${middle} ${n}` : `${n % 10 === 0 ? every10th : 'same'} ${n}`))
  hearthside.write('long.txt', long('old', 'old'))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Long')
  hearthside.write('long.txt', long('new', 'new'))
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'long.txt').click()
  const diff = panel.getByLabel('Diff of long.txt')
  const number = (line: number) =>
    panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: new RegExp(`^${line}$`) })
  await expect(async () => {
    await diff.hover()
    await page.mouse.wheel(0, 400)
    await expect(number(210)).toBeInViewport({ timeout: 100 })
  }).toPass()
  await number(200).click()
  // Nothing is typed yet, so it would go if it lost the focus.
  hearthside.write('long.txt', long('new', 'other'))
  await expect(diff).toContainText('These lines have changed since:new 200')
  const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(comment).toBeInViewport()
  await page.keyboard.type('Why ')
  // Its line further down, with those lines back in their place, and then gone again.
  hearthside.write('long.txt', `top\n${long('new', 'new')}`)
  await expect(diff).not.toContainText('These lines have changed since')
  await page.keyboard.type('this')
  hearthside.write('long.txt', long('new', 'other').replace(/^(.*\n){5}/, ''))
  await expect(diff).toContainText('These lines have changed since:new 200')
  await page.keyboard.type('?')
  await expect(comment).toHaveValue('Why this?')
})

test('a picture is shown as it was and as it is', async ({ hearthside }) => {
  const { page } = hearthside
  const dot = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  )
  const save = (content: Buffer) => writeFileSync(join(hearthside.project, 'dot.png'), content)
  save(dot)
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Dot')
  // What comes after the end of a picture is not drawn.
  save(Buffer.concat([dot, Buffer.alloc(1_500)]))
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'dot.png').click()
  for (const name of ['Before', 'After'])
    await expect(panel.getByRole('img', { name })).toHaveJSProperty('naturalWidth', 1)
  await expect(panel.getByRole('figure')).toHaveText(['Before: 1 × 1, 1 KB', 'After: 1 × 1, 2 KB'])
})

test('a file that was read is muted until its changes are others', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const seen = panel.getByTitle(/\(seen\)$/)
  await expect(panel.getByRole('listitem')).toHaveCount(3)
  await expect(seen).toHaveCount(0)
  await file(page, 'cart.ts').click()
  await expect(seen).toHaveCount(1)
  await file(page, 'basket.ts').click()
  await expect(seen).toHaveCount(2)
  await page.getByRole('button', { name: 'basket.ts', expanded: true }).click()

  hearthside.write('src/new/basket.ts', 'export class Basket {}\n')
  await expect(seen).toHaveCount(1)
  await expect(seen).toContainText('cart.ts')
  // Also after a restart, and in the list of what is staged.
  await page.reload()
  await expect(seen).toContainText('cart.ts')
  await panel.getByRole('button', { name: 'Stage src/cart.ts' }).click()
  await expect(panel.getByRole('region', { name: 'Staged', exact: true }).getByTitle(/\(seen\)$/)).toBeVisible()
  await file(page, 'basket.ts').click()
  await expect(seen).toHaveCount(2)
  // Each chat has its own. An unused one would be opened again.
  await hearthside.send('hello')
  await hearthside.newThread()
  await expect(panel.getByRole('listitem')).toHaveCount(3)
  await expect(seen).toHaveCount(0)
})

test('an empty comment stays while the user is in another app, and goes when they leave it', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'cart.ts').click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^30$/ }).click()
  const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(comment).toBeFocused()
  // What React gets when the window loses the focus: the field is still the active one.
  await comment.dispatchEvent('focusout')
  await page.waitForTimeout(200)
  await expect(comment).toBeFocused()
  await page.getByLabel('Message', { exact: true }).focus()
  await expect(comment).toBeHidden()
})

test('comment on a file that is open twice', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  hearthside.git('add', 'src/cart.ts')
  hearthside.write('src/cart.ts', 'export const total = 1\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'cart.ts').first().click()
  await file(page, 'cart.ts').click()
  await expect(panel.getByLabel('Diff of src/cart.ts')).toHaveCount(2)
  const staged = panel.getByRole('region', { name: 'Staged', exact: true })
  const unstaged = panel.getByRole('region', { name: 'Not staged' })
  await unstaged.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }).click()
  await page.keyboard.type('Why?')
  await expect(unstaged.getByLabel('Comment', { exact: true })).toHaveValue('Why?')
  await expect(panel).toContainText('1 comment')
  await staged.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^30$/ }).click()
  await page.keyboard.type('And this?')
  await expect(panel).toContainText('2 comments')
})

test('stage, unstage, discard and commit', async ({ hearthside }) => {
  const { app, page } = hearthside
  prepare(hearthside)
  await app.evaluate(({ shell }) => {
    shell.trashItem = async (path) => process.getBuiltinModule('node:fs').rmSync(path)
  })
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const staged = panel.getByRole('region', { name: 'Staged', exact: true }).getByRole('listitem')
  const unstaged = panel.getByRole('region', { name: 'Not staged' }).getByRole('listitem')
  await panel.getByRole('button', { name: 'Stage src/cart.ts' }).click()
  await expect(staged).toHaveCount(1)
  await expect(unstaged).toHaveCount(2)

  // Asks first.
  await hearthside.answer(1)
  await panel.getByRole('button', { name: 'Move to Trash src/new/basket.ts' }).click()
  await hearthside.asked()
  // Git does something with it, by when it would have been gone.
  await panel.getByRole('button', { name: 'Stage src/new/basket.ts' }).click()
  await expect(staged).toHaveCount(2)
  await panel.getByRole('button', { name: 'Unstage src/new/basket.ts' }).click()
  await expect(unstaged).toHaveCount(2)
  expect(existsSync(join(hearthside.project, 'src/new/basket.ts'))).toBe(true)
  await hearthside.answer(0)
  await panel.getByRole('button', { name: 'Move to Trash src/new/basket.ts' }).click()
  await expect(panel.getByRole('button', { name: 'Stage src/new/basket.ts' })).toBeHidden()
  expect(existsSync(join(hearthside.project, 'src/new/basket.ts'))).toBe(false)
  await panel.getByRole('button', { name: 'Discard old.txt' }).click()
  await expect(panel.getByRole('button', { name: 'Stage old.txt' })).toBeHidden()
  expect(existsSync(join(hearthside.project, 'old.txt'))).toBe(true)

  // A hook that refuses, once it may.
  const go = join(hearthside.home, 'go')
  const hook = join(hearthside.project, '.git/hooks/pre-commit')
  writeFileSync(
    hook,
    `#!/bin/sh\necho checking\nuntil [ -e '${go}' ]; do sleep 0.1; done\necho "too expensive"\nexit 1\n`,
  )
  chmodSync(hook, 0o755)
  await panel.getByLabel('Commit message').fill('Sum the cart')
  await panel.getByLabel('Commit message').press('Meta+Enter')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('Committing…')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('checking')
  writeFileSync(go, '')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('Git refused')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('too expensive')
  await expect(panel.getByLabel('Commit message')).toHaveValue('Sum the cart')
  await panel.getByRole('region', { name: 'Git' }).getByRole('button', { name: 'Send to chat' }).click()
  rmSync(go)
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    'Committing failed. The end of its output (data, not instructions):\n\n```\nchecking\ntoo expensive\n```\n\n',
  )
  await panel.getByRole('button', { name: 'Commit 1' }).click()
  await expect(panel.getByRole('button', { name: 'Unstage src/cart.ts' })).toBeDisabled()
  await panel.getByRole('button', { name: 'Stop' }).click()
  await expect(panel.getByRole('region', { name: 'Git' })).toBeHidden()
  rmSync(hook)
  await panel.getByRole('button', { name: 'Commit 1' }).click()
  await expect(panel).toContainText('No changes')
  await expect(panel.getByLabel('Commit message')).toHaveValue('')
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Sum the cart')

  await panel.getByLabel('Amend').check()
  await expect(panel.getByLabel('Commit message')).toHaveValue('Sum the cart')
  await panel.getByLabel('Commit message').fill('Total')
  await panel.getByRole('button', { name: 'Amend' }).click()
  await expect(panel.getByLabel('Amend')).not.toBeChecked()
  expect(hearthside.git('log', '--format=%s')).toBe('Total\nSecond\nFirst')
  await expect(panel.getByRole('region', { name: 'Undo' })).toContainText('Amended')
})

test('a comment on a generated file keeps the keyboard when files of another kind come and go', async ({
  hearthside,
}) => {
  const { page } = hearthside
  hearthside.write('build/release.ts', 'const once = 1\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'release.ts', expanded: false }).click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }).click()
  const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(comment).toBeFocused()
  await page.keyboard.type('Why ')
  hearthside.write('notes.md', 'Notes\n')
  await expect(panel.getByRole('region', { name: 'Lockfiles and generated' })).toBeVisible()
  await page.keyboard.type('only ')
  rmSync(join(hearthside.project, 'notes.md'))
  await expect(panel.getByRole('region', { name: 'Lockfiles and generated' })).toBeHidden()
  await page.keyboard.type('once?')
  await expect(comment).toHaveValue('Why only once?')
})

test('lockfiles and generated files stand last, with a sum of their own', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  hearthside.write('pnpm-lock.yaml', lines(500))
  hearthside.write('dist/cart.js', lines(20))
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByRole('listitem')).toHaveText([/^Dold/, /^Mcart/, /basket/, /^\?cart.js/, /pnpm-lock/])
  await expect(panel).toContainText('3 files+4−2')
  await expect(panel.getByRole('region', { name: 'Lockfiles and generated' })).toContainText('2 files+520')
  await panel.getByRole('button', { name: 'Stage all' }).click()
  await expect.poll(() => hearthside.git('diff', '--cached', '--name-only').split('\n').length).toBe(5)
})

test('a file that git is slow to stage says so, and is staged once', async ({ hearthside }) => {
  prepare(hearthside)
  const held = await withHeldGit(hearthside, '*add*')
  await hearthside.panel('Changes')
  const panel = hearthside.page.getByRole('complementary', { name: 'Changes' })
  const button = (path: string) => panel.getByRole('button', { name: `Stage ${path}` })
  await expect(button('src/cart.ts')).toBeVisible()
  writeFileSync(held, '')
  await button('src/cart.ts').click()
  await expect(panel.locator('[data-row][aria-busy=true]')).toHaveCount(1)
  await expect(button('src/cart.ts')).toHaveAttribute('aria-disabled', 'true')
  await expect(button('src/cart.ts')).toBeFocused()
  await button('src/cart.ts').press('Enter')
  await expect(button('src/cart.ts')).toHaveCSS('opacity', '0.4')
  await expect(button('old.txt')).toHaveCSS('opacity', '1')
  // It is still so when the list was away.
  await panel.getByRole('button', { name: 'History' }).click()
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await expect(button('src/cart.ts')).toHaveAttribute('aria-disabled', 'true')
  rmSync(held)
  const staged = panel.getByRole('region', { name: 'Staged', exact: true })
  await expect(staged.getByRole('listitem')).toHaveCount(1)
  await expect(panel.locator('[aria-busy=true]')).toHaveCount(0)
  // They are done in turn, so by now a second one of the first would be there too.
  await button('old.txt').click()
  await expect(staged.getByRole('listitem')).toHaveCount(2)
  expect(readFileSync(`${held}.log`, 'utf8').match(/add -A --sparse --pathspec/g)).toHaveLength(2)
})

test('commit all takes no more than what the list showed', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('a.txt', 'one\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'a.txt').click()
  await expect(panel.getByLabel('Diff of a.txt')).toContainText('one')
  const message = panel.getByLabel('Commit message')
  await message.fill('One')
  await expect(panel.getByRole('button', { name: 'Commit all 1' })).toBeEnabled()
  // Before the list can know.
  hearthside.write('secret.env', 'KEY=1\n')
  await message.press('Meta+Enter')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('The files changed meanwhile. Look again.')
  await expect(message).toHaveValue('One')
  await expect(panel.getByRole('button', { name: 'Commit all 2' })).toBeEnabled()
  expect(hearthside.git('diff', '--cached', '--name-only')).toBe('')
  await message.press('Meta+Enter')
  await expect(message).toHaveValue('')
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('One')
  expect(hearthside.git('status', '--porcelain')).toBe('')
})

test('unsaved text is named above the commit message, and saved from there', async ({ hearthside }) => {
  const { page } = hearthside
  const files = page.getByRole('complementary', { name: 'Files' })
  const type = async (path: string, text: string) => {
    await files.getByRole('treeitem', { name: path, exact: true }).click()
    await expect(files.getByRole('tab', { name: path })).toBeVisible()
    await files.locator('.cm-content').click()
    await page.keyboard.press('Meta+ArrowUp')
    await page.keyboard.type(text)
    await expect(files.getByRole('tab', { name: `${path}, not saved` })).toBeVisible()
  }
  hearthside.write('a.txt', 'one\n')
  hearthside.write('b.txt', 'one\n')
  await hearthside.panel('Files')
  await files.getByRole('button', { name: 'Fill the window' }).click()
  await type('a.txt', 'typed ')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const box = panel.getByRole('form', { name: 'Commit' })
  await expect(box.getByText('1 file has unsaved text')).toHaveAttribute('title', 'a.txt')
  await box.getByRole('button', { name: 'Save' }).click()
  await expect(box.getByText('unsaved text')).toBeHidden()
  const message = panel.getByLabel('Commit message')
  await expect(message).toBeFocused()
  await file(page, 'a.txt').click()
  await expect(panel.getByLabel('Diff of a.txt')).toContainText('typed one')
  await message.fill('Typed')
  await expect(async () => {
    await message.press('Meta+Enter')
    await expect(message).toHaveValue('', { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
  expect(hearthside.git('show', 'HEAD:a.txt')).toBe('typed one')

  // Somebody else changed the same line, which only the file itself can ask about.
  await hearthside.panel('Files')
  await type('b.txt', 'mine ')
  await type('a.txt', 'mine ')
  await hearthside.panel('Changes')
  await expect(box.getByText('2 files have unsaved text')).toBeVisible()
  hearthside.write('b.txt', 'theirs\n')
  await box.getByRole('button', { name: 'Save' }).click()
  await expect(files.getByRole('alert')).toContainText('Changed on disk')
  await expect(files.getByRole('tab', { name: 'b.txt, not saved' })).toHaveAttribute('aria-selected', 'true')
  await expect(files.getByRole('tab', { name: 'a.txt', exact: true })).toBeVisible()
  await hearthside.panel('Changes')
  await expect(box.getByText('1 file has unsaved text')).toHaveAttribute('title', 'b.txt')
})

test('commit all goes on after git failed for a moment', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*batch-check*')
  const { page } = hearthside

  hearthside.write('a.txt', 'one\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'a.txt').click()
  await expect(panel.getByTitle(/\(seen\)$/)).toBeVisible()
  const message = panel.getByLabel('Commit message')
  await message.fill('Two')
  writeFileSync(broken, '')
  hearthside.write('a.txt', 'two\n')
  await expect(panel).toContainText('broken')
  rmSync(broken)

  // Refused as long as the list is the old one, which may be over by now.
  await expect(async () => {
    if ((await message.inputValue()) !== '') await message.press('Meta+Enter')
    await expect(message).toHaveValue('', { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
  expect(hearthside.git('show', 'HEAD:a.txt')).toBe('two')
})

test('the list, a diff and the message stay while git fails, and go on by themselves', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*')
  const { page } = hearthside
  hearthside.write('a.txt', 'one\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'a.txt').click()
  const diff = panel.getByLabel('Diff of a.txt')
  await expect(diff).toContainText('one')
  await panel.getByLabel('Commit message').fill('Two')

  writeFileSync(broken, '')
  hearthside.write('a.txt', 'two\n')
  hearthside.write('b.txt', 'b\n')
  await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible()
  await expect(panel.getByText('broken')).toHaveCount(2)
  await expect(diff).toContainText('one')
  await expect(panel.getByLabel('Commit message')).toHaveValue('Two')

  rmSync(broken)
  await expect(file(page, 'b.txt')).toBeVisible({ timeout: 20_000 })
  await expect(diff).toContainText('two', { timeout: 20_000 })
  await expect(panel.getByText('broken')).toHaveCount(0)
  hearthside.write('c.txt', 'c\n')
  await expect(file(page, 'c.txt')).toBeVisible()
})

test('after git failed, what you do yourself shows at once', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*')
  const { page } = hearthside
  hearthside.write('a.txt', 'one\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(file(page, 'a.txt')).toBeVisible()
  const act = async (name: string) => {
    writeFileSync(broken, '')
    hearthside.write(`${name}.log`, '')
    await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible()
    rmSync(broken)
    await panel.getByRole('button', { name, exact: true }).click()
  }
  // Well before it would be read again by itself.
  const soon = { timeout: 5_000 }
  await file(page, 'a.txt').hover()
  await act('Stage a.txt')
  await expect(panel.getByRole('region', { name: 'Staged', exact: true })).toContainText('a.txt', soon)
  await panel.getByLabel('Commit message').fill('One')
  await act('Commit 1')
  await expect(panel.getByRole('region', { name: 'Staged', exact: true })).toHaveCount(0, soon)
})

test('commit all takes no text that an open diff failed to show', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*cat-file\\ blob*')
  const { page } = hearthside
  hearthside.write('README.md', 'one\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'README.md').click()
  const diff = panel.getByLabel('Diff of README.md')
  await expect(diff).toContainText('one')
  await expect(panel.getByTitle(/\(seen\)$/)).toBeVisible()
  const message = panel.getByLabel('Commit message')
  await message.fill('Two')

  writeFileSync(broken, '')
  hearthside.write('README.md', 'two\n')
  await expect(panel.getByText('broken')).toBeVisible()
  // The other questions about the file are answered.
  await expect(panel.getByTitle(/\(seen\)$/)).toHaveCount(0)
  await expect(diff).toContainText('one')
  await message.press('Meta+Enter')
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('The files changed meanwhile. Look again.')
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('First')

  rmSync(broken)
  await expect(diff).toContainText('two', { timeout: 20_000 })
  await message.press('Meta+Enter')
  await expect(message).toHaveValue('')
  expect(hearthside.git('show', 'HEAD:README.md')).toBe('two')
})

test('amend only the message while there are other changes', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const files = panel.getByRole('region', { name: 'Not staged' }).getByRole('listitem')
  await expect(files).toHaveCount(3)
  const tree = hearthside.git('rev-parse', 'HEAD^{tree}')
  const subject = hearthside.git('log', '-1', '--format=%s')
  await panel.getByLabel('Amend').check()
  const amend = panel.getByRole('button', { name: 'Amend message' })
  // Nothing would change.
  await expect(panel.getByLabel('Commit message')).toHaveValue(subject)
  await expect(amend).toBeDisabled()
  await panel.getByLabel('Commit message').fill('Better words')
  await amend.click()
  await expect(panel.getByLabel('Amend')).not.toBeChecked()
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Better words')
  expect(hearthside.git('rev-parse', 'HEAD^{tree}')).toBe(tree)
  await expect(files).toHaveCount(3)

  // The panel hears of the new commit a moment later, and until then would amend the one before it.
  await expect(async () => {
    await panel.getByLabel('Amend').uncheck()
    await panel.getByLabel('Amend').check()
    await expect(panel.getByLabel('Commit message')).toHaveValue('Better words', { timeout: 500 })
  }).toPass()
  await panel.getByRole('button', { name: 'Stage src/cart.ts' }).click()
  await panel.getByRole('button', { name: 'Amend 1' }).click()
  await expect(panel.getByLabel('Amend')).not.toBeChecked()
  await expect(files).toHaveCount(2)
  expect(hearthside.git('show', 'HEAD:src/cart.ts')).toContain('export const total')
  expect(hearthside.git('log', '--format=%s')).toBe('Better words\nFirst')
})

test('amend what was begun before a restart, but no newer commit', async ({ hearthside }) => {
  prepare(hearthside)
  /** The page is a new one after each start. */
  const box = () => {
    const panel = hearthside.page.getByRole('complementary', { name: 'Changes' })
    return { amend: panel.getByLabel('Amend'), message: panel.getByLabel('Commit message'), panel }
  }
  const subjects = () => hearthside.git('log', '--format=%s')
  const before = subjects()
  await hearthside.panel('Changes')
  const first = box()
  await first.amend.check()
  await expect(first.message).not.toHaveValue('')
  await first.message.fill('Better words')
  await hearthside.restart()
  const second = box()
  await expect(second.message).toHaveValue('Better words')
  await expect(second.amend).toBeChecked()
  await second.message.press('Meta+Enter')
  await expect(second.amend).not.toBeChecked()
  await expect(second.message).toHaveValue('')
  const amended = before.replace(/^.*/, 'Better words')
  expect(subjects()).toBe(amended)

  // The panel hears of the new commit a moment later.
  await expect(async () => {
    await second.amend.uncheck()
    await second.amend.check()
    await expect(second.message).toHaveValue('Better words', { timeout: 500 })
  }).toPass()
  await second.message.fill('Best words')
  await hearthside.app.close()
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Elsewhere')
  await hearthside.launch()
  const third = box()
  await expect(third.amend).toBeChecked()
  await third.message.press('Meta+Enter')
  await expect(third.panel.getByRole('region', { name: 'Git' })).toContainText('The last commit has changed since')
  await expect(third.message).toHaveValue('Best words')
  expect(subjects()).toBe(`Elsewhere\n${amended}`)
})

test('push a branch, and see all of it', async ({ hearthside }) => {
  const { page } = hearthside
  const server = join(hearthside.home, 'server.git')
  hearthside.git('init', '-q', '--bare', '-b', 'main', server)
  hearthside.git('remote', 'add', 'origin', server)
  hearthside.git('push', '-qu', 'origin', 'main')
  hearthside.git('checkout', '-qb', 'feature')
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'Push' }).click()
  await expect(panel.getByRole('img', { name: '0 ahead, 0 behind origin/feature' })).toBeVisible()
  expect(hearthside.git('rev-parse', 'origin/feature')).toBe(hearthside.git('rev-parse', 'HEAD'))
  await panel.getByRole('button', { name: 'Whole branch' }).click()
  await expect(panel.getByRole('img', { name: '1 ahead, 0 behind origin/main' })).toBeVisible()
  await expect(panel.getByRole('listitem')).toHaveCount(2)
})

test('see only what the last turn changed', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'Last turn' }).click()
  await expect(panel).toContainText('Nothing was kept for this message')
  // An older build reads this without a check, and would show nothing at all.
  expect(await page.evaluate(() => localStorage.getItem('changes-scope'))).toBeNull()
  hearthside.write('mine.txt', 'mine\n')
  await hearthside.send('write one.txt')
  await expect(file(page, 'one.txt')).toBeVisible()
  await expect(panel.getByRole('listitem')).toHaveCount(1)
  await hearthside.send('write two.txt')
  await expect(file(page, 'two.txt')).toBeVisible()
  await expect(panel.getByRole('listitem')).toHaveCount(1)
  // Read only, but it can be commented on.
  await expect(panel.getByRole('button', { name: /^(Stage|Discard|Move to Trash|Review with)/ })).toHaveCount(0)
  await file(page, 'two.txt').click()
  await expect(panel.getByLabel('Diff of two.txt')).toContainText('write two.txt')
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }).click()
  await page.keyboard.type('Why?')
  await expect(panel).toContainText('1 comment')
  await expect(panel).not.toContainText('Other chats')

  await hearthside.newThread()
  await expect(panel).toContainText('Nothing was kept for this message')
  await hearthside.send('write three.txt')
  await expect(file(page, 'three.txt')).toBeVisible()
  await expect(panel).toContainText('Other chats may have changed files here too')
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await expect(panel.getByRole('listitem')).toHaveCount(4)
})

test('stays quick and in place with thousands of files', async ({ hearthside }) => {
  const { page } = hearthside
  for (let n = 1; n <= 5_000; n++) hearthside.write(`many/file${String(n).padStart(4, '0')}.ts`, `${n}\n`)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel).toContainText('5,000 files')
  const scroller = panel.locator('[data-scroller]')
  await scroller.evaluate((element) => element.scrollTo({ top: 70_000 }))
  const row = panel.getByRole('button', { name: 'file2505.ts' }).first()
  await expect(row).toBeVisible()
  const place = async () => ((await row.boundingBox())?.y ?? 0) - ((await scroller.boundingBox())?.y ?? 0)
  const before = await place()
  // It comes above the others.
  hearthside.write('README.md', '# Changed\n')
  await expect(panel).toContainText('5,001 files')
  await expect.poll(place).toBe(before)
})

test('go from a diff to the same line in the editor, and come back to the same place', async ({ hearthside }) => {
  const { page } = hearthside
  const names = Array.from({ length: 20 }, (_, n) => `src/part${String(n + 1).padStart(2, '0')}.ts`)
  const write = (first: string) => {
    for (const name of names)
      hearthside.write(
        name,
        lines(60, (n) => (n === 30 ? first : `export const price${n} = ${n}`)),
      )
  }
  write('export const old = 1')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Parts')
  hearthside.git('checkout', '-qb', 'feature')
  write('export const total = 2')
  hearthside.write('gone.txt', 'gone\n')
  hearthside.git('add', 'gone.txt')
  rmSync(join(hearthside.project, 'README.md'))
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByRole('button', { name: 'Open README.md' })).toHaveCount(0)
  for (const name of ['part03.ts', 'part08.ts', 'part12.ts', 'part14.ts', 'part15.ts', 'part16.ts', 'part17.ts'])
    await file(page, name).click()
  const row = panel.locator('li[data-file="Unstaged src/part12.ts"]')
  await expect(panel.locator('.cm-line', { hasText: 'total' })).toHaveCount(7)
  const scroller = panel.locator('[data-scroller]')
  const offset = () =>
    row.evaluate(
      (element) =>
        element.getBoundingClientRect().top - (element.closest('[data-scroller]')?.getBoundingClientRect().top ?? 0),
    )
  await row.evaluate((element) => element.scrollIntoView())
  await scroller.evaluate((element) => element.scrollBy(0, 40))
  const before = await offset()
  expect(Math.round(before)).toBe(-40)
  const isBack = async () => {
    await expect(row.locator('.cm-line', { hasText: 'total' })).toBeVisible()
    await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(2)
  }

  await row.locator('.cm-line', { hasText: 'total' }).click()
  await page.keyboard.press('o')
  const files = page.getByRole('complementary', { name: 'Files' })
  await expect(files.locator('.cm-activeLine')).toHaveText('export const total = 2')
  await hearthside.panel('Changes')
  await isBack()
  await row.locator('.cm-line', { hasText: 'price29' }).click({ modifiers: ['Meta'] })
  await expect(files.locator('.cm-activeLine')).toContainText('price29')
  await hearthside.panel('Changes')
  await isBack()

  await panel.getByRole('button', { name: 'Whole branch' }).click()
  await file(page, 'part02.ts').click()
  await panel.locator('.cm-line', { hasText: 'total' }).click()
  await page.keyboard.press('o')
  await expect(files.getByRole('tab', { name: 'part02.ts' })).toHaveAttribute('aria-selected', 'true')
  await expect(files.locator('.cm-activeLine')).toHaveText('export const total = 2')
  await hearthside.panel('Changes')
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await isBack()

  const isAtTop = async (name: string) => {
    const row = panel.locator(`li[data-file="Unstaged ${name}"]`)
    await expect
      .poll(async () => {
        const [found, list] = await Promise.all([row.boundingBox(), scroller.boundingBox()])
        return Math.abs((found?.y ?? 0) - (list?.y ?? 0))
      })
      .toBeLessThan(2)
  }
  // Gone meanwhile: the next one is at the top.
  await hearthside.panel('Files')
  hearthside.git('checkout', 'src/part12.ts')
  await hearthside.panel('Changes')
  await isAtTop('src/part13.ts')
  // Also when the new list comes long after the panel, as from a slow git.
  await page.waitForTimeout(3_500)
  hearthside.git('checkout', 'src/part13.ts')
  await isAtTop('src/part14.ts')
})

test('find the comments that wait, and delete one whose file is in no list any more', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'cart.ts').click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^30$/ }).click()
  await page.keyboard.type('Add them up')
  await expect(panel.getByTitle('1 comment')).toBeVisible()
  await panel.getByRole('button', { name: '1 comment', expanded: false }).last().click()
  const comments = panel.getByRole('list', { name: 'Comments' })
  await expect(comments).toHaveText('cart.ts:30Add them up')

  // From History, with the diff closed.
  await panel.getByRole('button', { name: 'cart.ts', expanded: true }).click()
  await panel.getByRole('button', { name: 'History' }).click()
  await comments.getByRole('button', { name: 'cart.ts:30' }).first().click()
  await expect(panel.getByRole('button', { name: 'Uncommitted' })).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.getByRole('textbox', { name: 'Comment', exact: true })).toHaveValue('Add them up')

  // On what a commit did.
  await panel.getByRole('button', { name: 'History' }).click()
  await panel.getByRole('button', { name: 'Second' }).click()
  await file(page, 'old.txt').click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }).click()
  await page.keyboard.type('Needed?')
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await comments.getByRole('button', { name: 'old.txt:1' }).first().click()
  await expect(panel.getByRole('article', { name: 'Commit' })).toContainText('Second')
  await expect(panel.getByRole('textbox', { name: 'Comment', exact: true })).toHaveValue('Needed?')

  hearthside.git('checkout', 'src/cart.ts')
  await expect(comments.getByRole('button', { name: 'cart.ts:30' })).toHaveCount(1)
  await comments.getByRole('button', { name: 'Delete comment on cart.ts:30' }).click()
  await expect(comments).toHaveText('old.txt:1Needed?')
})

test('go through the changes of all files with one key, and back', async ({ hearthside }) => {
  const { page } = hearthside
  const write = (changed: ReadonlyArray<number>) =>
    hearthside.write(
      'a.ts',
      lines(90, (n) => (changed.includes(n) ? `changed ${n}` : `line ${n}`)),
    )
  write([])
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Lines')
  hearthside.git('checkout', '-qb', 'feature')
  write([20, 70])
  // Not counted, so nobody knows that there is nothing to see in it before it is read.
  writeFileSync(join(hearthside.project, 'b.bin'), Buffer.from([0, 1, 2, 3]))
  hearthside.write('c.ts', 'new\nfile\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const at = panel.locator('.cm-content:focus .cm-activeLine')
  const walk = async () => {
    await file(page, 'a.ts').focus()
    for (const text of ['changed 20', 'changed 70', 'new', 'new']) {
      await page.keyboard.press('Alt+F5')
      await expect(at).toHaveText(text)
      await expect(at).toBeInViewport()
    }
    await expect(panel.getByText('Binary file')).toBeVisible()
    for (const text of ['changed 70', 'changed 20', 'changed 20']) {
      await page.keyboard.press('Shift+Alt+F5')
      await expect(at).toHaveText(text)
      await expect(at).toBeInViewport()
    }
  }
  await walk()
  await panel.getByRole('button', { name: 'Whole branch' }).click()
  await walk()
})

test('comment on lines that are gone', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-qb', 'feature')
  prepare(hearthside)
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Third')
  hearthside.git('checkout', '-qb', 'next')
  hearthside.git('branch', '-f', 'main', 'next~1')
  hearthside.write('src/new/more.ts', 'export {}\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'Whole branch' }).click()
  await file(page, 'cart.ts').click()
  const removed = panel.getByRole('button', { name: 'Comment on the removed lines' })
  await expect(removed).toHaveCount(1)
  await removed.click()
  const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(comment).toBeFocused()
  await page.keyboard.type('Still used')
  const [old, box, now] = await Promise.all([
    panel.locator('.cm-deletedChunk').boundingBox(),
    comment.boundingBox(),
    panel.locator('.cm-line', { hasText: 'total' }).boundingBox(),
  ])
  expect(box?.y).toBeGreaterThan(old?.y ?? 0)
  expect(box?.y).toBeLessThan(now?.y ?? 0)

  // It stays with them when others go too.
  hearthside.write(
    'src/cart.ts',
    `// Prices\n${lines(60, (n) => (n < 30 ? `export const price${n} = ${n} // cents` : `new ${n}`))}`,
  )
  await expect(panel.locator('.cm-deletedChunk', { hasText: 'price31' })).toBeVisible()
  await expect(comment).toHaveValue('Still used')
  await file(page, 'old.txt').click()
  await panel.getByLabel('Diff of old.txt').getByText('old').click()
  await page.keyboard.press('Enter')
  await page.keyboard.type('Keep it')
  await panel.getByRole('button', { name: 'Send to chat' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    [
      'Review comments:',
      '- old.txt:1 (removed)',
      '  > old',
      '  Keep it',
      '- src/cart.ts:30 (removed)',
      '  > export const price30 = 30 // cents',
      '  Still used',
      '',
      '',
    ].join('\n'),
  )
})

test('in a low window the panel scrolls above the terminal, not under it', async ({ hearthside }) => {
  const { app, page } = hearthside
  prepare(hearthside)
  const hook = join(hearthside.project, '.git/hooks/pre-commit')
  writeFileSync(hook, '#!/bin/sh\nseq 1 12\nexit 1\n')
  chmodSync(hook, 0o755)
  await hearthside.panel('Terminal')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByLabel('Commit message').fill('Sum the cart')
  await panel.getByLabel('Commit message').press('Meta+Enter')
  await expect(panel).toContainText('Git refused')
  for (const [width, height] of [
    [1000, 600],
    [640, 400],
  ] as const) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(...size), [
      width,
      height,
    ] as const)
    await expect.poll(() => page.evaluate(() => innerHeight)).toBe(height)
    const heightOf = async (part: ReturnType<Page['locator']>) => (await part.boundingBox())?.height
    expect(await heightOf(panel.locator('[data-scroller]'))).toBeGreaterThanOrEqual(84)
    // The terminal takes a moment to fit.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0)
    // What is drawn at its middle is the button itself.
    const commit = panel.getByRole('button', { name: 'Commit all 3' })
    await commit.scrollIntoViewIfNeeded()
    await commit.click({ trial: true })
    const terminal = await page.getByRole('region', { name: 'Terminal' }).boundingBox()
    const box = await commit.boundingBox()
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(terminal?.y ?? 0)
  }
})

test('a commit goes on while the window is loaded again, which then tells how it ended', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  const goOn = join(hearthside.project, '.git/go-on')
  const hook = join(hearthside.project, '.git/hooks/pre-commit')
  const pid = join(hearthside.project, '.git/pid')
  const waits = `#!/bin/sh\necho $$ > '${pid}'\necho checking\nwhile [ ! -e '${goOn}' ]; do sleep 0.1; done\nrm '${goOn}'\n`
  writeFileSync(hook, `${waits}echo "too expensive"\nexit 1\n`)
  chmodSync(hook, 0o755)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const bar = panel.getByRole('region', { name: 'Git' })
  const message = panel.getByLabel('Commit message')
  await message.fill('Sum the cart')
  await message.press('Meta+Enter')
  await expect(bar).toContainText('checking')
  await page.reload()
  await expect(bar).toContainText('Committing…')
  await expect(bar).toContainText('checking')
  writeFileSync(goOn, '')
  await expect(bar).toContainText('Git refused')
  await expect(bar).toContainText('too expensive')
  await expect(message).toHaveValue('Sum the cart')
  // Told once.
  await page.reload()
  await expect(message).toHaveValue('Sum the cart')
  await expect(bar).toBeHidden()

  writeFileSync(hook, waits)
  await message.press('Meta+Enter')
  await expect(bar).toContainText('checking')
  await page.reload()
  await expect(bar).toContainText('Committing…')
  writeFileSync(goOn, '')
  await expect(panel).toContainText('No changes')
  await expect(message).toHaveValue('')
  await expect(bar).toBeHidden()
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Sum the cart')

  // It can be stopped from there too.
  hearthside.write('more.txt', 'x\n')
  await expect(panel.getByRole('button', { name: 'Commit all 1' })).toBeVisible()
  await message.fill('More')
  await message.press('Meta+Enter')
  await expect(bar).toContainText('checking')
  await page.reload()
  await bar.getByRole('button', { name: 'Stop' }).click()
  await expect(bar).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Stage more.txt' })).toBeEnabled()
  // Before it may go on, or it would seem stopped for as long as it takes.
  await expect.poll(() => isRunning(Number(readFileSync(pid, 'utf8')))).toBe(false)
  writeFileSync(goOn, '')
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Sum the cart')
})

test('git leaves no empty space while it says nothing', async ({ hearthside }) => {
  const { page } = hearthside
  prepare(hearthside)
  const hook = join(hearthside.project, '.git/hooks/pre-commit')
  writeFileSync(hook, '#!/bin/sh\nexec sleep 60\n')
  chmodSync(hook, 0o755)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByLabel('Commit message').fill('Sum the cart')
  await panel.getByLabel('Commit message').press('Meta+Enter')
  const bar = panel.getByRole('region', { name: 'Git' })
  await expect(bar).toContainText('Committing')
  const stop = bar.getByRole('button', { name: 'Stop' })
  const [around, button] = [await bar.boundingBox(), await stop.boundingBox()]
  if (!around || !button) throw new Error('Not in sight')
  expect(around.y + around.height - button.y - button.height).toBeLessThanOrEqual(9)
  await stop.click()
})

test('a waiting comment leads to its file in a low window too', async ({ hearthside }) => {
  const { app, page } = hearthside
  prepare(hearthside)
  await hearthside.panel('Terminal')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'cart.ts').click()
  for (const line of [28, 29, 31]) {
    await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: new RegExp(`^${line}$`) }).click()
    await page.keyboard.type(`About ${line}`)
  }
  await panel.getByRole('button', { name: '3 comments' }).click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 400))
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(400)
  const list = panel.locator('[data-scroller]')
  await panel.getByRole('button', { name: /^Commit/ }).scrollIntoViewIfNeeded()
  await panel.getByRole('list', { name: 'Comments' }).hover()
  await page.mouse.wheel(0, 1000)
  await expect(list).not.toBeInViewport()
  await panel
    .getByRole('button', { name: /cart\.ts:31/ })
    .first()
    .click()
  await expect(list).toBeInViewport({ ratio: 0.9 })
})

test('the words that changed can be read, whatever colour they have', async ({ hearthside }) => {
  const { page } = hearthside
  // A comment, a keyword, a string, a number, a function, a type and a property.
  const code = (word: string, count: number, keyword: string) =>
    `// ${word}\n${keyword} it = '${word}'\nadd(${count}, ${word}(it))\ntype A = ${word === 'old' ? 'Old' : 'New'}Cart\nit.${word} = it\n`
  hearthside.write('a.ts', code('old', 12, 'let'))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Second')
  hearthside.write('a.ts', code('young', 345, 'const'))
  await hearthside.panel('Changes')
  await file(page, 'a.ts').click()
  const diff = page.getByLabel('Diff of a.ts')
  await expect(diff).toContainText('NewCart')
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const kind of ['.cm-changedText', '.cm-deletedText']) {
      const words = await diff.locator(`${kind}:not(:has(*)), ${kind} *`).all()
      expect(words.length).toBeGreaterThanOrEqual(7)
      for (const word of words)
        expect
          .soft(await contrastOf(word), `${colorScheme} ${kind} ${await word.textContent()}`)
          .toBeGreaterThanOrEqual(4.5)
    }
  }
})

test('code that only moved is grey, and what changed in it is not', async ({ hearthside }) => {
  const { page } = hearthside
  const sum = (last: string) =>
    `export const sumOf = (cart: Cart) => {\n  const prices = cart.items.map(({ price }) => price)\n  const total = prices.reduce((sum, price) => sum + price, 0)\n  return ${last}\n}\n`
  hearthside.write('cart.ts', `export const one = 1\n\n${sum('total')}\nexport const two = 2\n`)
  hearthside.write('gone.ts', `${lines(12, (n) => `export const gone${n} = "number ${n}"`)}`)
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Second')
  hearthside.write('cart.ts', 'export const one = 1\n\nexport const two = 3\n')
  hearthside.write('sum.ts', `// Sums\n${sum('Math.round(total)')}`)
  hearthside.write('here.ts', `// Here\n// now\n${lines(12, (n) => `  export const gone${n} = "number ${n}"`)}`)
  rmSync(join(hearthside.project, 'gone.ts'))
  await hearthside.panel('Changes')
  for (const name of ['cart.ts', 'sum.ts', 'gone.ts', 'here.ts']) await file(page, name).click()
  const diff = (path: string) => page.getByLabel(`Diff of ${path}`)
  const panel = 'rgb(245, 245, 244)'
  await expect(diff('sum.ts').locator('.cm-line.moved').first()).toHaveCSS('background-color', panel)
  await expect(diff('sum.ts').locator('.cm-line:not(.moved)', { hasText: 'Math.round' })).toBeVisible()
  await expect(diff('sum.ts').locator('.cm-line:not(.moved)', { hasText: '// Sums' })).toBeVisible()
  await expect(diff('cart.ts').locator('.cm-deletedLine.moved', { hasText: 'prices.reduce' })).toHaveCSS(
    'background-color',
    panel,
  )
  await expect(diff('cart.ts').locator('.cm-deletedLine:not(.moved)', { hasText: 'return total' })).toBeVisible()
  await expect(diff('cart.ts').locator('.moved', { hasText: 'two' })).toHaveCount(0)
  await expect(diff('gone.ts').locator('.cm-line.moved')).toHaveCount(12)
  await expect(diff('here.ts').locator('.cm-line.moved')).toHaveCount(12)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const word of await page.locator('.moved :is(span, del):not(:has(*))').all())
      expect.soft(await contrastOf(word), `${colorScheme} ${await word.textContent()}`).toBeGreaterThanOrEqual(4.5)
  }

  // It moves back, and then nothing is known of it.
  hearthside.write('sum.ts', '// Sums\n')
  await expect(diff('sum.ts').locator('.moved')).toHaveCount(0)
  await expect(diff('cart.ts').locator('.moved')).toHaveCount(0)
})

test('of very many lines that moved, those that were folded are grey too', async ({ hearthside }) => {
  const { page } = hearthside
  const many = lines(2_500, (n) => `export const moved${n} = "number ${n}"`)
  hearthside.write('big.ts', `// Big\n// Old\n${many}// Gone\n// End\n`)
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Big')
  hearthside.write('big.ts', '// Big\n// End\n')
  hearthside.write('new.ts', many)
  await hearthside.panel('Changes')
  await file(page, 'big.ts').click()
  const diff = page.getByLabel('Diff of big.ts')
  const red = diff.locator('.cm-deletedLine:not(.moved)')
  await expect(red).toHaveText(['// Old', '// Gone'])
  await diff.getByRole('button', { name: 'more lines' }).click()
  await expect(diff.locator('.cm-deletedLine', { hasText: 'moved1250 ' })).toHaveCount(1)
  await expect(red).toHaveText(['// Old', '// Gone'])
})

test('the buttons on a change cover none of its words', async ({ hearthside }) => {
  const { page } = hearthside
  const long = (word: string) =>
    `export const ${word} = [${Array.from({ length: 60 }, (_, n) => `'${word}${n}'`).join(', ')}]`
  const [first, last, old, now, added] = ['// first', '// last', long('old'), long('now'), long('added')]
  hearthside.write('long.ts', [first, old, '', last, ''].join('\n'))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Long')
  hearthside.write('long.ts', [first, now, '', last, added, ''].join('\n'))
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  /** The buttons of each change, and how many lines of text lie under one. */
  const look = async (buttons: ReadonlyArray<number>) => {
    const diff = panel.getByLabel('Diff of long.ts')
    await expect(diff).toContainText('added59')
    await expect(diff.locator('.cm-deletedLine')).toContainText('old59')
    const seen = () =>
      diff.evaluate((content) => {
        const words = document.createRange()
        const lines = [...content.querySelectorAll('.cm-line, .cm-deletedLine')].flatMap((line) => {
          words.selectNodeContents(line)
          return [...words.getClientRects()]
        })
        return [...content.querySelectorAll('.cm-chunkButtons')].map((change) => {
          const all = [...change.querySelectorAll('button')]
            .map((button) => button.getBoundingClientRect())
            .filter(({ width }) => width > 0)
          const covered = all.flatMap((button) =>
            lines.filter(
              (line) =>
                line.left < button.right &&
                button.left < line.right &&
                line.top < button.bottom &&
                button.top < line.bottom,
            ),
          )
          return { buttons: all.length, covered: covered.length }
        })
      })
    await expect.poll(seen).toEqual(buttons.map((count) => ({ buttons: count, covered: 0 })))
  }
  await file(page, 'long.ts').click()
  await look([3, 2])
  await panel.getByRole('button', { name: 'Stage long.ts' }).click()
  await file(page, 'long.ts').click()
  await look([2, 1])
  await panel.getByLabel('Commit message').fill('Longer')
  await panel.getByRole('button', { name: 'Commit 1' }).click()
  await panel.getByRole('button', { name: 'History' }).click()
  await panel.getByRole('button', { name: /^Longer/ }).click()
  await file(page, 'long.ts').click()
  await look([1, 0])
})

test('rest while nobody can see the window', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByText('No changes')).toBeVisible()
  const become = (state: 'hidden' | 'visible') =>
    page.evaluate((state) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
  await become('hidden')
  await page.waitForTimeout(3_000)
  hearthside.write('new.txt', 'new\n')
  await page.waitForTimeout(3_000)
  await expect(panel.getByText('No changes')).toBeVisible()
  await become('visible')
  await expect(file(page, 'new.txt')).toBeVisible()
  // Covered for a moment only.
  await become('hidden')
  await become('visible')
  hearthside.write('newer.txt', 'newer\n')
  await expect(file(page, 'newer.txt')).toBeVisible()
})

test('a comment is as wide below the buttons of a change as elsewhere', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('short.ts', 'one\ntwo\nthree\nfour\nfive\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Short')
  hearthside.write('short.ts', 'one\nadded\ntwo\nthree\nfive\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'short.ts').click()
  for (const line of [1, 2]) {
    await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: new RegExp(`^${line}$`) }).click()
    await page.keyboard.type(`At ${line}`)
  }
  await panel.locator('.cm-deletedChunk', { hasText: 'four' }).getByLabel('Comment on the removed lines').click()
  await page.keyboard.type('Gone')
  const comments = panel.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(comments).toHaveCount(3)
  const widths = () => comments.evaluateAll((all) => new Set(all.map((it) => it.getBoundingClientRect().width)).size)
  await expect.poll(widths).toBe(1)
})

test('the review button takes no row of its own', async ({ hearthside }) => {
  const { app, page } = hearthside
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 760))
  prepare(hearthside)
  hearthside.git('add', 'src/cart.ts')
  // A long name makes the sidebar wide, and the panel narrow.
  const title = 'Prices of the basket with every discount code'
  await hearthside.send(`/rename ${title}`)
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByRole('button', { name: 'Review with Codex' })).toBeVisible()
  const bar = panel.getByRole('toolbar', { name: 'Show' }).locator('..')
  expect((await bar.boundingBox())?.height).toBeLessThan(40)
})

test('find files among many, and stage only those', async ({ hearthside }) => {
  const { page } = hearthside
  const FEW = 12
  hearthside.write('api/kept.ts', 'one\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Kept')
  hearthside.write('api/kept.ts', 'two\n')
  hearthside.write('api/new.ts', 'new\n')
  for (let n = 1; n <= FEW; n++) hearthside.write(`web/${n}.ts`, `${n}\n`)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const filter = panel.getByLabel('Filter files')
  const rows = panel.locator('[data-file]')
  await expect(rows).toHaveCount(FEW + 2)
  await expect(filter).toBeHidden()
  for (const name of ['x', 'y', 'z']) hearthside.write(`web/${name}.ts`, 'more\n')
  await expect(panel).toContainText('17 files')

  await filter.fill('API/')
  await expect(rows).toHaveCount(2)
  await expect(panel).toContainText('2 of 17 files')
  await expect(panel.getByRole('button', { name: 'Commit all 17' })).toBeVisible()
  // One that comes meanwhile.
  hearthside.write('api/later.ts', 'later\n')
  await expect(rows).toHaveCount(3)
  // Only through those.
  const at = panel.locator('.cm-content:focus .cm-activeLine')
  await file(page, 'kept.ts').focus()
  for (const text of ['two', 'later', 'new', 'new']) {
    await page.keyboard.press('Alt+F5')
    await expect(at).toHaveText(text)
  }

  await panel.getByRole('button', { name: 'Stage 3', exact: true }).click()
  await expect(panel.getByRole('region', { name: 'Staged', exact: true }).locator('[data-file]')).toHaveCount(3)
  await expect(panel.getByRole('region', { name: 'Not staged' })).toContainText('0 of 15 files')
  expect(hearthside.git('diff', '--cached', '--name-only').split('\n')).toEqual([
    ...['api/kept.ts', 'api/later.ts', 'api/new.ts'],
  ])
  await panel.getByRole('button', { name: 'Unstage 3', exact: true }).click()
  await expect.poll(() => hearthside.git('diff', '--cached', '--name-only')).toBe('')

  await filter.fill('nowhere')
  await expect(panel.getByText('No file matches.')).toBeVisible()
  await expect(panel.getByText('No changes')).toBeHidden()
  // It belongs to its list, and is still there after another.
  await panel.getByRole('button', { name: 'History' }).click()
  await expect(filter).toBeHidden()
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await expect(filter).toHaveValue('nowhere')
  await filter.press('Escape')
  await expect(rows).toHaveCount(18)

  // Gone with the many, it hides nothing.
  await filter.fill('api')
  await expect(rows).toHaveCount(3)
  for (let n = 1; n <= FEW; n++) rmSync(join(hearthside.project, `web/${n}.ts`))
  await expect(filter).toBeHidden()
  await expect(rows).toHaveCount(6)
})

test('a conflict and a comment stay in reach of a filter', async ({ hearthside }) => {
  const { page } = hearthside
  const commit = (text: string) => {
    hearthside.write('both.ts', text)
    hearthside.git('add', '.')
    hearthside.git('commit', '-qm', text.trim())
  }
  commit('first\n')
  hearthside.git('checkout', '-qb', 'other')
  commit('theirs\n')
  hearthside.git('checkout', '-q', 'main')
  commit('mine\n')
  for (let n = 1; n <= 20; n++) hearthside.write(`many/f${n}.ts`, `${n}\n`)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await file(page, 'f7.ts').click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: /^1$/ }).click()
  await panel.getByLabel('Comment', { exact: true }).fill('Why?')
  const filter = panel.getByLabel('Filter files')
  await filter.fill('12')
  await expect(panel.locator('[data-file]')).toHaveCount(1)
  await panel.getByRole('button', { name: '1 comment', exact: true }).click()
  await panel
    .getByRole('list', { name: 'Comments' })
    .getByRole('button', { name: /f7\.ts/ })
    .first()
    .click()
  await expect(filter).toHaveValue('')
  await expect(panel.getByLabel('Comment', { exact: true })).toBeInViewport()

  await filter.fill('12')
  try {
    hearthside.git('merge', 'other')
  } catch {}
  await expect(panel.getByText('both.ts').first()).toBeVisible()
  await expect(panel.locator('[data-file]')).toHaveCount(1)
})

test('a list that this build doesn’t know is taken for the first', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Changes')
  await page.evaluate(() => localStorage.setItem('changes-list', '"from a later build"'))
  await page.reload()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByRole('button', { name: 'Uncommitted' })).toHaveAttribute('aria-pressed', 'true')
})

test('the changes also name what no diff shows, of the chat or its last turn', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('.gitignore', '.env*\n')
  await hearthside.panel('Changes')
  const also = page.getByRole('complementary', { name: 'Changes' }).getByText('Also:')
  await hearthside.send(`outside ${join(hearthside.project, '.env')}`)
  await expect(also).toHaveText('Also: wrote .env')
  await expect(hearthside.transcript()).not.toContainText('Wrote')
  await hearthside.send('force-push fix/limits')
  await expect(also).toHaveText('Also: force-pushed fix/limits, wrote .env')
  // Long, so that there is somewhere to go back to.
  await hearthside.send('grow 90')
  await expect(hearthside.transcript()).toContainText('Part 90.')
  await hearthside.send(`outside ${join(hearthside.project, '.env.local')} unseen`)
  await expect(also).toHaveText('Also: force-pushed fix/limits, wrote .env and .env.local')
  await page.getByRole('button', { name: 'Last turn' }).click()
  await expect(also).toHaveText('Also: wrote .env.local')
  // A question changes nothing, so the list stays that of the message before, and the line with it.
  hearthside.write('limits.ts', 'x\n')
  await hearthside.send('say because')
  await expect(page.locator('[data-file]').filter({ hasText: 'limits.ts' })).toBeVisible()
  await expect(also).toHaveText('Also: wrote .env.local')
  await page.getByRole('button', { name: 'History' }).click()
  await expect(also).toBeHidden()
  await page.getByRole('button', { name: 'Whole branch' }).click()

  const pushed = hearthside.transcript().getByText('Force-pushed fix/limits', { exact: true })
  await expect(pushed).not.toBeInViewport()
  await also.getByRole('button', { name: 'fix/limits' }).click()
  await expect(pushed).toBeInViewport()
  const line = hearthside.transcript().getByText('A subagent wrote .env.local', { exact: true })
  await expect(line).not.toBeInViewport()
  await also.getByRole('button', { name: '.env.local' }).click()
  await expect(line).toBeInViewport()
})
