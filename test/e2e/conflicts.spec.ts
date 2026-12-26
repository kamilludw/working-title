import { execFileSync } from 'node:child_process'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, type Hearthside, test, withHeldGit } from './harness.ts'

const PRICES = ['export const milk = 1', 'export const bread = 2', '', '', '', 'export const eggs = 3', '']
const prices = (changes: Readonly<Record<number, string>> = {}) =>
  PRICES.map((line, index) => changes[index] ?? line).join('\n')
const read = (hearthside: Hearthside, path: string) => readFileSync(join(hearthside.project, path), 'utf8')

/** The branch `basket`, and work of somebody else on `main` that is only on the server and disagrees with it. */
const disagree = (hearthside: Hearthside) => {
  const { home } = hearthside
  const git = (...args: ReadonlyArray<string>) => hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', ...args)
  hearthside.write('src/prices.ts', prices())
  hearthside.write('old.txt', 'old\n')
  git('add', '.')
  git('commit', '-qm', 'Prices')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(home, 'server.git')])
  git('remote', 'add', 'origin', join(home, 'server.git'))
  git('push', '-q', 'origin', 'main')
  hearthside.write('src/prices.ts', prices({ 0: 'export const milk = 10', 5: 'export const eggs = 30' }))
  rmSync(join(hearthside.project, 'old.txt'))
  git('commit', '-qam', 'Raise the prices')
  git('push', '-q', 'origin', 'main')
  git('checkout', '-qb', 'basket', 'HEAD~1')
  hearthside.write('src/prices.ts', prices({ 0: 'export const milk = 1.5', 5: 'export const eggs = 3.5' }))
  hearthside.write('old.txt', 'older\n')
  git('commit', '-qam', 'Cents')
}

test('update the branch, solve what disagrees and go on', async ({ hearthside }) => {
  const { page } = hearthside
  disagree(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel).toContainText('1 behind origin/main')
  await panel.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(panel).toContainText('Merging origin/main into basket')
  await expect(panel.getByRole('button', { name: 'Continue' })).toBeDisabled()
  const conflicts = panel.getByRole('region', { name: 'Conflicts', exact: true })
  await expect(conflicts.getByRole('listitem')).toHaveCount(2)
  await conflicts.getByRole('button', { name: 'Stage src/prices.ts' }).click()
  await expect(page.getByText('Conflict marks are left in src/prices.ts')).toBeVisible()
  await expect(conflicts.getByRole('listitem')).toHaveCount(2)

  await conflicts.getByRole('button', { name: 'old.txt' }).first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(conflicts.getByRole('button', { name: 'prices.ts' }).first()).toBeFocused()
  await page.keyboard.press('Enter')
  const view = panel.getByRole('region', { name: 'Conflicts in src/prices.ts' })
  await expect(view.getByRole('status')).toHaveText('2 conflicts')
  await expect(view.locator('.cm-side-current').first()).toContainText('basket')
  await expect(view.locator('.cm-side-incoming').first()).toContainText('origin/main')
  await view.locator('.cm-side-incoming').first().getByRole('button', { name: 'Take' }).click()
  await expect(view.getByRole('status')).toHaveText('1 conflict')
  // It is in the file at once, and so never lost.
  await expect.poll(() => read(hearthside, 'src/prices.ts')).toMatch(/^export const milk = 10\n/)
  await view.getByRole('button', { name: 'Take both' }).click()
  await expect(view.getByRole('status')).toHaveText('No conflicts left')
  await page.keyboard.press('Meta+z')
  await expect(view.getByRole('status')).toHaveText('1 conflict')
  await page.keyboard.press('Meta+Shift+z')
  await view.getByText('eggs = 3.5').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' // each')
  await view.getByRole('button', { name: 'Mark as solved' }).click()

  // On to the next one, which has only one side.
  await expect(panel.getByRole('region', { name: 'Conflicts in old.txt' })).toContainText(
    'Deleted in origin/main, changed in basket',
  )
  await panel.getByRole('button', { name: 'Keep the file' }).click()
  expect(read(hearthside, 'src/prices.ts')).toBe(
    prices({ 0: 'export const milk = 10', 5: 'export const eggs = 3.5 // each\nexport const eggs = 30' }),
  )
  await expect(panel.getByRole('button', { name: 'Continue' })).toBeEnabled()
  await panel.getByRole('button', { name: 'Continue' }).click()
  await expect(panel.getByRole('region', { name: 'In progress' })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Commit', exact: true })).toBeVisible()
  expect(hearthside.git('log', '-1', '--format=%s')).toBe("Merge remote-tracking branch 'origin/main' into basket")
  expect(read(hearthside, 'old.txt')).toBe('older\n')

  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText('Finished the merge')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(panel).toContainText('1 behind origin/main')
  await expect(undo).toBeHidden()
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Cents')
})

test('a rebase from elsewhere is seen, handed to the agent and taken back', async ({ hearthside }) => {
  const { page } = hearthside
  disagree(hearthside)
  const before = hearthside.git('rev-parse', 'basket')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  // The way is remembered.
  await panel.getByText('Rebase', { exact: true }).click()
  await expect(panel.getByRole('radio', { name: 'Rebase' })).toBeChecked()
  hearthside.write('README.md', 'changed')
  await panel.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(panel.getByRole('region', { name: 'Git' })).toContainText('Commit or stash your changes first.')
  hearthside.git('checkout', '-q', 'README.md')

  expect(() => hearthside.git('rebase', 'origin/main')).toThrow()
  await expect(panel).toContainText('Rebasing basket onto origin/main 1 of 1')
  // While git is still at it, the file is a change like any other.
  const conflicts = panel.getByRole('region', { name: 'Conflicts', exact: true })
  await conflicts.getByRole('button', { name: 'prices.ts', exact: false }).first().click()
  const view = panel.getByRole('region', { name: 'Conflicts in src/prices.ts' })
  // What git calls ours is the base here.
  await expect(view.locator('.cm-side-current').first()).toContainText('origin/main')
  // An agent goes on with the same file.
  writeFileSync(join(hearthside.project, 'src/prices.ts'), read(hearthside, 'src/prices.ts').replace('1.5', '1.7'))
  await expect(view).toContainText('milk = 1.7')
  await view.getByRole('button', { name: 'basket', exact: true }).click()
  await expect(view.getByRole('status')).toHaveText('No conflicts left')
  await view.getByRole('button', { name: 'Back to the changes' }).click()
  await expect.poll(() => read(hearthside, 'src/prices.ts')).toContain('milk = 1.7\n')

  await panel.getByRole('button', { name: 'Let the agent solve it' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /^Rebasing basket onto origin\/main.*- old\.txt/s,
  )
  await hearthside.answer(1)
  await panel.getByRole('button', { name: 'Abort…' }).click()
  await expect(panel).toContainText('Rebasing')
  await hearthside.answer(0)
  await panel.getByRole('button', { name: 'Abort…' }).click()
  await expect(panel.getByRole('region', { name: 'In progress' })).toHaveCount(0)
  expect(hearthside.git('rev-parse', 'HEAD')).toBe(before)
  await expect(panel).toContainText('1 behind origin/main')
  await expect(panel.getByRole('radio', { name: 'Rebase' })).toBeChecked()
})

test('what was committed during a rebase can be gone back to after an abort', async ({ hearthside }) => {
  const { page } = hearthside
  disagree(hearthside)
  expect(() => hearthside.git('rebase', 'origin/main')).toThrow()
  hearthside.write('new.txt', 'new\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'More')
  const work = hearthside.git('rev-parse', 'HEAD')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await hearthside.answer(0)
  await panel.getByRole('button', { name: 'Abort…' }).click()
  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText(`Left ${work.slice(0, 7)}, which no branch has`)
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => hearthside.git('rev-parse', 'HEAD')).toBe(work)
})

test('a chat keeps its branch and ticket while a rebase waits', async ({ hearthside }) => {
  const { page } = hearthside
  disagree(hearthside)
  hearthside.git('worktree', 'add', '-q', '-b', 'ORCH-42-cents', '../shop-orch42', 'basket')
  const where = page.getByRole('button', { name: /^Works in/ })
  await where.click()
  await page.getByRole('dialog', { name: 'Where to work' }).getByRole('button', { name: 'ORCH-42-cents' }).click()
  await hearthside.send('hello')
  const row = hearthside.sidebar().getByRole('listitem').filter({ hasText: 'hello' })
  await expect(row).toContainText('ORCH-42')
  const folder = join(dirname(hearthside.project), 'shop-orch42')
  expect(() => execFileSync('git', ['rebase', 'origin/main'], { cwd: folder, stdio: 'pipe' })).toThrow()
  await expect(where).toHaveAttribute('title', /^Rebasing ORCH-42-cents\n/)
  await expect(where).toHaveText('ORCH-42-cents')
  await expect(row).toContainText('ORCH-42')
  await page.keyboard.press('ControlOrMeta+K')
  await page.keyboard.type('cents 42')
  await expect(page.getByRole('option', { name: 'hello' })).toBeVisible()
})

test('what the user wrote stays when it can’t be saved, also after a restart', async ({ hearthside }) => {
  disagree(hearthside)
  expect(() => hearthside.git('merge', 'origin/main')).toThrow()
  const file = join(hearthside.project, 'src/prices.ts')
  const open = async () => {
    const panel = hearthside.page.getByRole('complementary', { name: 'Changes' })
    await panel.getByRole('button', { name: 'prices.ts', exact: false }).first().click()
    return panel.getByRole('region', { name: 'Conflicts in src/prices.ts' })
  }
  await hearthside.panel('Changes')
  let view = await open()
  // The other lists are still there to be looked at meanwhile.
  await hearthside.page.getByRole('button', { name: 'History', exact: true }).click()
  await expect(view).toHaveCount(0)
  await hearthside.page.getByRole('button', { name: 'Uncommitted', exact: true }).click()

  chmodSync(file, 0o444)
  await view.getByText('eggs = 3.5').click()
  await hearthside.page.keyboard.press('End')
  await hearthside.page.keyboard.type(' // each')
  await expect(hearthside.page.getByText('is not yours to change')).toBeVisible()
  chmodSync(file, 0o644)
  // In another line it is merged, and saved like all else here.
  writeFileSync(file, read(hearthside, 'src/prices.ts').replace('1.5', '1.7'))
  await expect.poll(() => read(hearthside, 'src/prices.ts')).toMatch(/milk = 1\.7.*eggs = 3\.5 \/\/ each/s)
  await expect(hearthside.page.getByText('is not yours to change')).toBeHidden()

  chmodSync(file, 0o444)
  await hearthside.page.keyboard.type('!')
  await expect(hearthside.page.getByText('is not yours to change')).toBeVisible()
  chmodSync(file, 0o644)
  writeFileSync(file, read(hearthside, 'src/prices.ts').replace('eggs = 3.5', 'eggs = 3.7'))
  await expect(view.getByRole('alert')).toContainText('The file changed meanwhile')
  await view.getByRole('button', { name: 'Back to the changes' }).click()
  await hearthside.restart()

  // Over the open files, until one of them has something to say.
  const report = join(hearthside.home, 'report.md')
  await hearthside.send(`outside ${report}`)
  await hearthside.page.getByText(`Changed ${report}`).click()
  await hearthside.page.getByRole('button', { name: report, exact: true }).click()
  await expect(hearthside.page.getByRole('region', { name: 'File', exact: true })).toBeVisible()
  await hearthside.panel('Changes')

  view = await open()
  await expect(view).toContainText('eggs = 3.5 // each!')
  await view.getByRole('button', { name: 'Keep mine' }).click()
  await expect.poll(() => read(hearthside, 'src/prices.ts')).toContain('eggs = 3.5 // each!')
  expect(read(hearthside, 'src/prices.ts')).toContain('milk = 1.7')

  // Somebody else solves it while the user has text that isn't in the file: then the Files panel has that.
  chmodSync(file, 0o444)
  await view.getByText('eggs = 3.5').click()
  await hearthside.page.keyboard.press('End')
  await hearthside.page.keyboard.type('00')
  await expect(hearthside.page.getByText('is not yours to change')).toBeVisible()
  hearthside.git('add', 'src/prices.ts')
  await expect(view).toHaveCount(0)
  await hearthside.panel('Files')
  await expect(hearthside.page.getByRole('complementary', { name: 'Files' })).toContainText('eggs = 3.5 // each!00')
})

test('say that there are conflicts where their list is not shown', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('idea.txt', 'idea\n')
  hearthside.git('stash', '-qu')
  disagree(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const tab = (name: string) => panel.getByRole('toolbar', { name: 'Show' }).getByRole('button', { name })
  const list = panel.getByRole('region', { name: 'Conflicts', exact: true })
  const lead = panel.getByRole('button', { name: 'Conflicts in 2 files' })
  const stash = panel.getByRole('article', { name: 'Stash' })
  await panel.getByRole('region', { name: 'Stashes' }).getByRole('button', { name: 'Stashes' }).click()
  const open = () =>
    panel
      .getByRole('region', { name: 'Stashes' })
      .getByRole('button', { name: /^Unnamed/ })
      .first()
      .click()
  await open()
  await expect(stash).toBeVisible()
  await panel.getByRole('button', { name: 'Update', exact: true }).click()
  await lead.click()
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(stash).toHaveCount(0)
  await expect(lead).toHaveCount(0)

  await open()
  await expect(lead).toBeVisible()
  await tab('Uncommitted').click()
  await expect(list).toBeVisible()

  await tab('History').click()
  await panel.getByRole('button', { name: /^Cents/ }).click()
  const commit = panel.getByRole('article', { name: 'Commit' })
  await expect(commit).toBeVisible()
  await lead.click()
  await expect(list).toBeVisible()
  // What was being read is still there.
  await tab('History').click()
  await expect(commit).toBeVisible()
  await tab('History').click()
  await expect(commit).toHaveCount(0)
})

test('the sides to take for all conflicts can be told apart', async ({ hearthside }) => {
  const { app, page } = hearthside
  disagree(hearthside)
  hearthside.git('branch', '-m', 'feature/SHOP-412-basket-with-prices-in-cents')
  expect(() => hearthside.git('merge', 'origin/main')).toThrow()
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'prices.ts', exact: false }).first().click()
  const incoming = panel.getByRole('button', { name: 'origin/main', exact: true })
  const solved = panel.getByRole('button', { name: 'Mark as solved' })
  for (const width of [1440, 640]) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 900), width)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(width)
    await expect.poll(() => incoming.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(true)
    await expect(solved).toBeInViewport({ ratio: 1 })
  }
})

test('lead to the conflicts from a list that has nothing to compare with', async ({ hearthside }) => {
  const { page } = hearthside
  disagree(hearthside)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'Last turn' }).click()
  await panel.getByRole('button', { name: 'Update', exact: true }).click()
  await expect(panel).toContainText('Merging origin/main into basket')
  await expect(panel).toContainText('Nothing was kept for this message')
  await expect(panel.getByRole('button', { name: 'Continue' })).toBeDisabled()
  await expect(panel.getByRole('button', { name: 'Let the agent solve it' })).toBeVisible()
  await panel.getByRole('button', { name: 'Conflicts in 2 files' }).click()
  await expect(panel.getByRole('region', { name: 'Conflicts', exact: true }).getByRole('listitem')).toHaveCount(2)
})

test('a side is taken once while git is slow', async ({ hearthside }) => {
  disagree(hearthside)
  expect(() => hearthside.git('merge', 'origin/main')).toThrow()
  const held = await withHeldGit(hearthside, '*checkout-index*--stage=*')
  const { page } = hearthside
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'old.txt', exact: false }).first().click()
  const keep = panel.getByRole('button', { name: 'Keep the file' })
  const remove = panel.getByRole('button', { name: 'Delete the file' })
  await expect(keep).toBeEnabled()
  writeFileSync(held, '')
  await keep.click()
  await expect(keep).toBeDisabled()
  await expect(remove).toBeDisabled()
  rmSync(held)
  await expect(keep).toBeHidden()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(read(hearthside, 'old.txt')).toBe('older\n')
})
