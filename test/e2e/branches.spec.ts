import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test, withHeldGit } from './harness.ts'

const changes = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Changes' })
const commit = (hearthside: Hearthside, subject: string, written: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(written)) hearthside.write(path, text)
  hearthside.git('add', '.')
  hearthside.git('commit', '-q', '-m', subject)
  return hearthside.git('rev-parse', 'HEAD')
}
const withRemote = (hearthside: Hearthside) => {
  const remote = join(hearthside.home, 'acme', 'shop.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  hearthside.git('remote', 'add', 'origin', remote)
  hearthside.git('push', '-qu', 'origin', 'main')
}
const branch = (hearthside: Hearthside) => hearthside.git('branch', '--show-current')

test('say which ignored file is in the way of another branch', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add settings', { '.env': 'example\n' })
  hearthside.git('checkout', '-q', 'main')
  hearthside.write('.git/info/exclude', '.env\n')
  hearthside.write('.env', 'mine\n')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'Branch: ' }).click()
  await page.getByRole('dialog', { name: 'Branches' }).getByRole('button', { name: 'basket' }).first().click()
  const blocked = panel.getByRole('region', { name: 'Not switched' })
  await expect(blocked).toContainText('Your ignored files are in the way of basket')
  await expect(blocked).toContainText('Move away first: .env')
  // A stash would leave it there.
  await expect(blocked.getByRole('button', { name: 'Stash and switch' })).toBeHidden()
  expect(branch(hearthside)).toBe('main')
})

test('Enter before the branches are there', async ({ hearthside }) => {
  hearthside.git('branch', 'basket')
  await hearthside.panel('Changes')
  /** Types a name before there is a list, and then the keys. */
  const search = async (...keys: ReadonlyArray<string>) => {
    const { page } = hearthside
    const name = changes(hearthside).getByRole('button', { name: 'Branch: ' })
    const menu = page.getByRole('dialog', { name: 'Branches' })
    await expect(name).toHaveText('main')
    await hearthside.beforeAnswers(async () => {
      await name.click()
      await expect(menu).toContainText('Loading…')
      await page.keyboard.type('bask')
      for (const key of keys) await page.keyboard.press(key)
    })
    return { menu, name }
  }
  const typedOn = await search('Enter', 'e')
  await expect(typedOn.menu.getByRole('listitem')).toHaveCount(1)
  await expect(typedOn.name).toHaveText('main')

  await hearthside.restart()
  const wentOn = await search('Enter', 'ArrowDown')
  await expect(wentOn.menu.getByRole('listitem')).toHaveCount(1)
  await expect(wentOn.name).toHaveText('main')

  await hearthside.restart()
  const made = await search('Enter', 'ArrowDown', 'Enter', 's')
  await expect(made.menu.getByLabel('Branch name')).toHaveValue('s')
  await hearthside.page.waitForTimeout(1000)
  await hearthside.page.keyboard.press('Enter')
  await expect(made.name).toHaveText('s')
  hearthside.git('checkout', '-q', 'main')

  // It forgets the list.
  await hearthside.restart()
  const { menu, name } = await search('Enter')
  await expect(name).toHaveText('basket')
  await expect(menu).toBeHidden()
})

test('switch, make, rename and delete branches', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add a basket', { 'README.md': '# Basket\n' })
  hearthside.git('checkout', '-q', 'main')
  hearthside.git('worktree', 'add', '-q', '-b', 'checkout', join(hearthside.home, 'code', 'shop-checkout'))
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  const name = panel.getByRole('button', { name: 'Branch: ' })
  const menu = page.getByRole('dialog', { name: 'Branches' })
  const undo = panel.getByRole('region', { name: 'Undo' })

  // By keyboard.
  await name.press('Enter')
  await expect(menu.getByRole('listitem')).toHaveCount(3)
  await expect(menu.getByRole('listitem').filter({ hasText: 'checkout' })).toContainText('shop-checkout')
  await menu.getByRole('searchbox').fill('bask')
  await page.keyboard.press('Enter')
  await expect(name).toHaveText('basket')
  await expect(menu).toBeHidden()

  // With changes in the way.
  hearthside.write('README.md', '# Mine\n')
  await name.click()
  await menu.getByRole('button', { name: 'main', exact: false }).first().click()
  const blocked = panel.getByRole('region', { name: 'Not switched' })
  await expect(blocked).toContainText('in the way of main')
  await expect(blocked).toContainText('README.md')
  await blocked.getByRole('button', { name: 'Stash and switch' }).click()
  await expect(name).toHaveText('main')
  await expect(blocked).toBeHidden()
  expect(hearthside.git('stash', 'list')).toContain('Before switching to main')

  await name.click()
  await menu.getByRole('button', { name: 'New branch…' }).click()
  await menu.getByLabel('Branch name').fill('gift cards')
  await page.keyboard.press('Enter')
  await expect(name).toHaveText('gift-cards')
  await name.click()
  await menu.getByRole('button', { name: 'Rename gift-cards' }).click()
  await menu.getByLabel('Branch name').fill('vouchers')
  await menu.getByRole('button', { name: 'Rename' }).click()
  await expect(name).toHaveText('vouchers')

  // It has a commit that nothing else has.
  await hearthside.answer(1)
  await name.click()
  await menu.getByRole('button', { name: 'Delete basket' }).click()
  await expect(menu).toBeHidden()
  await hearthside.asked()
  expect(hearthside.git('branch', '--list', 'basket')).toContain('basket')
  await hearthside.answer(0)
  await name.click()
  await menu.getByRole('button', { name: 'Delete basket' }).click()
  await expect(undo).toContainText('Deleted basket')
  expect(hearthside.git('branch', '--list', 'basket')).toBe('')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(undo).toBeHidden()
  expect(hearthside.git('branch', '--list', 'basket')).toContain('basket')

  // One that is open in another folder is a chat there.
  await name.click()
  await menu.getByRole('button', { name: 'checkout', exact: false }).first().click()
  await expect(name).toHaveText('checkout')
  expect(branch(hearthside)).toBe('vouchers')
})

test('the menu waits with a branch that git looks at, and asks nothing once it is closed', async ({ hearthside }) => {
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add a basket', { 'README.md': '# Basket\n' })
  hearthside.git('checkout', '-q', 'main')
  hearthside.git('branch', 'vouchers')
  const held = await withHeldGit(hearthside, '*refs/heads/basket*')
  const { page } = hearthside
  await hearthside.panel('Changes')
  const name = changes(hearthside).getByRole('button', { name: 'Branch: ' })
  const menu = page.getByRole('dialog', { name: 'Branches' })
  const bin = menu.getByRole('button', { name: 'Delete basket' })
  const wasAsked = () => hearthside.app.evaluate(() => (globalThis as { asked?: boolean }).asked)
  await hearthside.answer(1)
  await name.click()
  writeFileSync(held, '')
  await bin.click()
  await expect(bin).toHaveAttribute('aria-disabled', 'true')
  await expect(menu.locator('[aria-busy=true]')).toContainText('basket')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  rmSync(held)
  // It waits for an answer that must not come, so only for a while.
  await page.waitForTimeout(1_000)
  expect(await wasAsked()).toBe(false)

  await name.click()
  writeFileSync(held, '')
  await bin.click()
  await expect(bin).toHaveAttribute('aria-disabled', 'true')
  // One at a time, or the answer for the first would drop the second without a word.
  await expect(menu.getByRole('button', { name: 'Delete vouchers' })).toHaveAttribute('aria-disabled', 'true')
  rmSync(held)
  await hearthside.asked()
  await expect(menu).toBeHidden()
  expect(hearthside.git('branch', '--list', 'basket')).toContain('basket')
})

test('stop a switch, and what a hook of it does', async ({ hearthside }) => {
  const { page } = hearthside
  const files = (text: string) =>
    Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`f${index}.txt`, `${text}\n`]))
  commit(hearthside, 'Files', files('main'))
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Other files', files('basket'))
  hearthside.git('checkout', '-q', 'main')
  hearthside.git('config', 'filter.slow.smudge', 'sleep 0.1; cat')
  hearthside.git('config', 'filter.slow.clean', 'cat')
  hearthside.write('.git/info/attributes', 'f*.txt filter=slow\n')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  const name = panel.getByRole('button', { name: 'Branch: ' })
  const git = panel.getByRole('region', { name: 'Git' })
  await name.click()
  await page.getByRole('dialog', { name: 'Branches' }).getByRole('button', { name: 'basket' }).first().click()
  await expect(git).toContainText('Switching…')
  await expect.poll(() => hearthside.git('diff', '--name-only')).not.toBe('')
  await git.getByRole('button', { name: 'Stop' }).click()
  // Git first finishes the files.
  await expect(git.getByRole('button', { name: 'Stopping…' })).toBeDisabled()
  await expect(name).toHaveText('basket', { timeout: 30_000 })
  await expect(git).toBeHidden()
  expect(hearthside.git('status', '--porcelain')).toBe('')

  hearthside.write('.git/hooks/pre-commit', '#!/bin/sh\necho checking\nsleep 60\n')
  hearthside.git('config', 'core.hooksPath', '.git/hooks')
  execFileSync('chmod', ['+x', join(hearthside.project, '.git/hooks/pre-commit')])
  hearthside.write('README.md', '# Mine\n')
  await expect(panel.getByRole('button', { name: 'Commit all 1' })).toBeVisible()
  const message = panel.getByRole('textbox', { name: 'Commit message' })
  await message.fill('Mine')
  await message.press('Meta+Enter')
  await expect(git).toContainText('checking')
  await git.getByRole('button', { name: 'Stop' }).click()
  await expect(git).toBeHidden()
  await expect(message).toHaveValue('Mine')
  expect(hearthside.git('log', '-1', '--format=%s')).toBe('Other files')
})

test('not without asking while an agent works there', async ({ hearthside }) => {
  hearthside.git('branch', 'basket')
  await hearthside.panel('Changes')
  await hearthside.send('wait for it')
  await expect(hearthside.page.getByRole('button', { name: 'Stop' }).first()).toBeVisible()
  await hearthside.answer(1)
  const name = changes(hearthside).getByRole('button', { name: 'Branch: ' })
  const menu = hearthside.page.getByRole('dialog', { name: 'Branches' })
  const pick = async () => {
    await name.click()
    await menu.getByRole('button', { name: 'basket' }).first().click()
    await expect(menu).toBeHidden()
  }
  await pick()
  // Or the next answer would be given to this question.
  await hearthside.asked()
  await expect(name).toHaveText('main')
  await hearthside.answer(0)
  await pick()
  await expect(name).toHaveText('basket')
})

test('the menu of a commit stays open while the branch changes', async ({ hearthside }) => {
  withRemote(hearthside)
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add a basket', { 'basket.ts': 'one\n' })
  hearthside.git('push', '-qu', 'origin', 'basket')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  await panel.getByRole('list', { name: 'Commits', exact: true }).getByText('Add a basket').click()
  const button = panel.getByRole('button', { name: 'What to do with this commit' })
  await button.click()
  const menu = hearthside.page.getByRole('dialog', { name: 'This commit' })
  await expect(menu).toBeVisible()
  await menu.evaluate((it) => it.setAttribute('data-same', ''))
  commit(hearthside, 'By an agent', { 'other.ts': 'one\n' })
  await expect(menu).toContainText('New branch here')
  await expect(menu.getByText(/keep changes/)).toBeVisible()
  await expect(menu).toHaveAttribute('data-same')
})

test('squash, reset, revert and force push', async ({ hearthside }) => {
  const { page } = hearthside
  withRemote(hearthside)
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add a basket', { 'basket.ts': 'one\n', 'milk.ts': 'milk\n' })
  commit(hearthside, 'Fix the basket', { 'basket.ts': 'two\n' })
  const last = commit(hearthside, 'Fix it again', { 'basket.ts': 'three\n' })
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  const undo = panel.getByRole('region', { name: 'Undo' })
  const commits = panel.getByRole('list', { name: 'Commits', exact: true }).getByRole('listitem')
  const subject = () => hearthside.git('log', '-1', '--format=%s')

  await panel.getByRole('button', { name: 'Squash…' }).click()
  const form = panel.getByRole('form', { name: 'Squash' })
  await expect(form.getByRole('checkbox')).toHaveCount(3)
  const text = form.getByRole('textbox')
  await expect(text).toHaveValue('Fix the basket\n\nFix it again')
  await form.getByRole('checkbox').last().check()
  await expect(text).toHaveValue('Add a basket\n\nFix the basket\n\nFix it again')
  await text.fill('Never mind')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await panel.getByRole('button', { name: 'Squash…' }).click()
  await expect(text).toHaveValue('Fix the basket\n\nFix it again')
  await text.fill('Add a basket that works')
  // What is written stays while the user looks elsewhere, and when they mark others.
  await panel.getByRole('button', { name: 'Uncommitted' }).click()
  await expect(form).toBeHidden()
  await panel.getByRole('button', { name: 'History' }).click()
  await expect(text).toHaveValue('Add a basket that works')
  await hearthside.panel('Files')
  await page.getByRole('treeitem', { name: 'milk.ts' }).click()
  await page.getByRole('button', { name: 'Blame' }).click()
  await page.locator('.cm-blame [data-commit]').click()
  await panel.getByRole('button', { name: 'What to do with this commit' }).click()
  await page.getByRole('dialog', { name: 'This commit' }).getByRole('button', { name: 'Squash the last 3…' }).click()
  await expect(text).toHaveValue('Add a basket that works')
  await form.getByRole('button', { name: 'Squash 3' }).click()
  await expect(commits).toHaveCount(2)
  expect(subject()).toBe('Add a basket that works')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(commits).toHaveCount(4)
  expect(hearthside.git('rev-parse', 'HEAD')).toBe(last)

  const act = async (row: number, action: string | RegExp) => {
    await commits.nth(row).getByRole('button').click()
    await panel.getByRole('button', { name: 'What to do with this commit' }).click()
    await page.getByRole('dialog', { name: 'This commit' }).getByRole('button', { name: action }).click()
  }
  await act(0, 'Revert')
  await expect(undo).toContainText(`Reverted ${last.slice(0, 7)}`)
  expect(subject()).toBe('Revert "Fix it again"')
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(undo).toBeHidden()

  hearthside.git('push', '-qu', 'origin', 'basket')
  await panel.getByRole('button', { name: 'History', exact: true }).last().click()
  await expect(commits).toHaveCount(4)
  await expect(panel.getByRole('img', { name: 'Not pushed' })).toHaveCount(0)
  await act(1, /^Reset to here/)
  await expect(undo).toContainText('Reset to')
  expect(hearthside.git('diff', '--cached', '--name-only')).toBe('basket.ts')
  hearthside.git('commit', '-qm', 'Fix it well')

  await panel.getByRole('button', { name: 'Force push…' }).click()
  await expect(undo).toContainText('Force pushed basket')
  expect(hearthside.git('ls-remote', 'origin', 'basket')).toContain(hearthside.git('rev-parse', 'HEAD'))
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect(undo).toBeHidden()
  expect(hearthside.git('ls-remote', 'origin', 'basket')).toContain(last)
})

test('a branch that went on here and on the server', async ({ hearthside }) => {
  withRemote(hearthside)
  const theirs = hearthside.home.concat('/theirs')
  execFileSync('git', ['clone', '-q', join(hearthside.home, 'acme', 'shop.git'), theirs])
  const push = (name: string) => {
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync('git', ['-c', 'user.name=C', '-c', 'user.email=c@e', ...args], { cwd: theirs, stdio: 'ignore' })
    git('fetch', '-q')
    git('checkout', '-qB', name, `origin/${name}`)
    git('commit', '-q', '--allow-empty', '-m', `Theirs on ${name}`)
    git('push', '-q', 'origin', name)
    hearthside.git('fetch', '-q')
  }
  const panel = changes(hearthside)
  const update = panel.getByRole('button', { name: 'Update', exact: true })
  const force = panel.getByRole('button', { name: 'Force push…' })
  const subjects = (count: number) => hearthside.git('log', `-${count}`, '--format=%s')
  await hearthside.panel('Changes')

  commit(hearthside, 'Mine on main', { 'a.ts': 'one\n' })
  push('main')
  await expect(panel).toContainText('Diverged from origin/main')
  await expect(force).toHaveCount(0)
  await panel.getByText('Rebase', { exact: true }).click()
  await expect(panel.getByRole('radio', { name: 'Rebase' })).toBeChecked()
  await update.click()
  await expect(panel.getByRole('img', { name: '1 ahead, 0 behind origin/main' })).toBeVisible()
  expect(subjects(2)).toBe('Mine on main\nTheirs on main')
  await expect(panel.getByRole('region', { name: 'Undo' })).toContainText('Updated from origin/main')
  await expect(update).toHaveCount(0)

  hearthside.git('checkout', '-qb', 'basket')
  hearthside.git('push', '-qu', 'origin', 'basket')
  commit(hearthside, 'Mine', { 'b.ts': 'one\n' })
  push('basket')
  // Behind both: first what is new in the branch itself.
  push('main')
  await expect(panel).toContainText('Diverged from origin/basket')
  await expect(update).toHaveCount(1)
  await expect(force).toBeVisible()
  await update.click()
  // Now for what is new in main, which would change what is pushed.
  await expect(panel).toContainText('Rebases pushed commits')
  await expect(panel).not.toContainText('Diverged')
  expect(subjects(2)).toBe('Mine\nTheirs on basket')

  // An update would bring back what was amended.
  hearthside.git('push', '-q', 'origin', 'basket')
  hearthside.git('commit', '-q', '--amend', '-m', 'Mine, better')
  await expect(force).toBeVisible()
  await expect(panel).toContainText('Rebases pushed commits')
  await expect(update).toHaveCount(1)
})

test('cherry-pick a commit of another branch, into a conflict', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-qb', 'other')
  const theirs = commit(hearthside, 'Theirs', { 'README.md': '# Theirs\n' })
  hearthside.git('checkout', '-q', 'main')
  commit(hearthside, 'Ours', { 'README.md': '# Ours\n' })
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'Branch: ' }).click()
  const menu = page.getByRole('dialog', { name: 'Branches' })
  await menu.getByRole('searchbox').fill(theirs.slice(0, 9))
  await menu.getByRole('button', { name: 'Show commit' }).click()
  await panel.getByRole('button', { name: 'What to do with this commit' }).click()
  await page.getByRole('button', { name: 'Cherry-pick onto main' }).click()
  await expect(panel.getByRole('button', { name: 'Abort' })).toBeVisible()
  await expect.poll(() => hearthside.git('status', '--porcelain')).toBe('UU README.md')
})

test('changes are not stashed under an agent without asking', async ({ hearthside }) => {
  hearthside.git('checkout', '-qb', 'basket')
  commit(hearthside, 'Add a basket', { 'README.md': '# Basket\n' })
  hearthside.git('checkout', '-q', 'main')
  hearthside.write('README.md', '# Mine\n')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'Branch: ' }).click()
  await hearthside.page
    .getByRole('dialog', { name: 'Branches' })
    .getByRole('button', { name: 'basket' })
    .first()
    .click()
  const stash = panel.getByRole('button', { name: 'Stash and switch' })
  await expect(stash).toBeEnabled()
  await hearthside.send('wait for it')
  await expect(hearthside.page.getByRole('button', { name: 'Stop' }).first()).toBeVisible()
  const asked = () =>
    hearthside.app.evaluate(({ dialog }) => {
      const messages: Array<string> = []
      dialog.showMessageBox = async (...args: ReadonlyArray<unknown>) => {
        messages.push((args.at(-1) as { message: string }).message)
        return { response: 1, checkboxChecked: false }
      }
      Object.assign(globalThis, { messages })
    })
  await asked()
  await stash.click()
  await expect
    .poll(() => hearthside.app.evaluate(() => (globalThis as { messages?: ReadonlyArray<string> }).messages))
    .toEqual(['An agent is working in this folder.'])
  await panel.getByRole('button', { name: 'Stash', exact: true }).click()
  await expect
    .poll(() => hearthside.app.evaluate(() => (globalThis as { messages?: ReadonlyArray<string> }).messages?.length))
    .toBe(2)
  // Pressed twice before the backend can say whether somebody works there, it still asks once.
  await hearthside.beforeAnswers(async () => {
    await stash.click()
    await stash.click()
  })
  const count = () =>
    hearthside.app.evaluate(() => (globalThis as { messages?: ReadonlyArray<string> }).messages?.length)
  await expect.poll(count).toBe(3)
  await stash.click()
  await expect.poll(count).toBe(4)
  expect(hearthside.git('stash', 'list')).toBe('')
  expect(branch(hearthside)).toBe('main')
})

test('a branch is not switched under an agent of another project in the same repo without asking', async ({
  hearthside,
}) => {
  const { app, page } = hearthside
  hearthside.git('branch', 'basket')
  hearthside.write('packages/web/index.ts', '')
  await app.evaluate(
    ({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    },
    join(hearthside.project, 'packages', 'web'),
  )
  await hearthside.sidebar().getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'web', exact: true })).toBeVisible()
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop' }).first()).toBeVisible()
  await hearthside
    .sidebar()
    .getByRole('region', { name: 'shop' })
    .getByRole('button', { name: /New chat$/ })
    .first()
    .click()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeHidden()
  await hearthside.panel('Changes')
  const pick = async () => {
    await changes(hearthside).getByRole('button', { name: 'Branch: ' }).click()
    await page.getByRole('dialog', { name: 'Branches' }).getByRole('button', { name: 'basket' }).first().click()
  }
  await hearthside.answer(1)
  await pick()
  await hearthside.asked()
  expect(branch(hearthside)).toBe('main')
  // Once it is idle, nobody is asked.
  hearthside.goOn()
  await expect(hearthside.sidebar().getByLabel('Working')).toHaveCount(0)
  await pick()
  await expect.poll(() => branch(hearthside)).toBe('basket')
})

test('squash still means the marked commits after an agent adds one', async ({ hearthside }) => {
  withRemote(hearthside)
  hearthside.git('checkout', '-qb', 'basket')
  for (const text of ['one', 'two', 'three']) commit(hearthside, `Basket ${text}`, { 'basket.ts': `${text}\n` })
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  await panel.getByRole('button', { name: 'Squash…' }).click()
  const form = panel.getByRole('form', { name: 'Squash' })
  await expect(form.getByRole('button', { name: 'Squash 2' })).toBeEnabled()
  commit(hearthside, 'Basket four', { 'basket.ts': 'four\n' })
  await expect(form.getByRole('checkbox')).toHaveCount(4)
  await expect(form.getByRole('checkbox', { name: 'Basket two' })).toBeChecked()
  await expect(form.getByRole('checkbox', { name: 'Basket one' })).not.toBeChecked()
  await form.getByRole('button', { name: 'Squash 3' }).click()
  await expect(form).toBeHidden()
  expect(hearthside.git('log', '--format=%s', 'main..')).toBe('Basket two\nBasket one')
})
