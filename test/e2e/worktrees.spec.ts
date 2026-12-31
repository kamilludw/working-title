import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Hearthside, test } from './harness.ts'

const where = ({ page }: Hearthside) => page.getByRole('button', { name: /^Works in/ })
const menu = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'Where to work' })
const sibling = ({ project }: Hearthside, name: string) => join(dirname(project), name)
const commit = (folder: string, name: string) => {
  writeFileSync(join(folder, name), name)
  execFileSync('git', ['add', '.'], { cwd: folder })
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', name], { cwd: folder })
}
const openProject = ({ page }: Hearthside) =>
  page.getByRole('navigation').getByRole('button', { name: 'shop', exact: true }).click()
const createWorktree = async (hearthside: Hearthside, branch: string) => {
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'New worktree…' }).click()
  await hearthside.page.keyboard.type(branch)
  await hearthside.page.keyboard.press('Enter')
}
/** Answers dialogs and keeps the last one. */
const answer = (hearthside: Hearthside, response: number, checkboxChecked: boolean) =>
  hearthside.app.evaluate(
    ({ dialog }, answer) => {
      dialog.showMessageBox = async (...args: ReadonlyArray<unknown>) => {
        Object.assign(globalThis, { asked: args.at(-1) })
        return answer
      }
    },
    { response, checkboxChecked },
  )
const asked = (hearthside: Hearthside) =>
  hearthside.app.evaluate(() => (globalThis as unknown as { asked: Electron.MessageBoxOptions }).asked)

test('choose what a new worktree starts from', async ({ hearthside }) => {
  const { page, project } = hearthside
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim()
  git('switch', '-qc', 'parent')
  commit(project, 'parent.txt')
  git('switch', '-q', 'main')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'New worktree…' }).click()
  const branch = page.getByLabel('Branch', { exact: true })
  const from = menu(hearthside).getByRole('button', { name: /^From / })
  await expect(from).toHaveText('From main')
  await branch.fill('parent')
  await expect(from).toHaveCount(0)
  await branch.fill('child')
  await from.click()
  await page.getByLabel('Search branches').fill('par')
  await page.keyboard.press('Enter')
  await expect(from).toHaveText('From parent')
  await expect(branch).toBeFocused()
  await expect(branch).toHaveValue('child')
  await page.keyboard.press('Enter')
  await expect(where(hearthside)).toHaveText('child')
  expect(git('rev-parse', 'child')).toBe(git('rev-parse', 'parent'))
})

test('a new branch has a name to begin with, from the message or the chat', async ({ hearthside }) => {
  const { page } = hearthside
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: hearthside.project })
  git('branch', 'kim/round-the-prices')
  await openProject(hearthside)
  await hearthside.openRow('Branches')
  await page.getByLabel('Ticket branches').fill('kim/{{slug}}')
  await page.keyboard.press('Enter')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()
  const branch = page.getByLabel('Branch', { exact: true })
  const open = async () => {
    await where(hearthside).click()
    await menu(hearthside).getByRole('button', { name: 'New worktree…' }).click()
  }
  await open()
  await expect(branch).toBeFocused()
  await expect(menu(hearthside).getByRole('button', { name: 'From main' })).toBeVisible()
  await expect(branch).toHaveValue('')
  await page.keyboard.press('Escape')
  await page.getByLabel('Message', { exact: true }).fill('Round the prices\nto cents')
  await open()
  await expect(branch).toHaveValue('kim/round-the-prices-2')
  await page.keyboard.type('mine')
  await expect(branch).toHaveValue('mine')
  await page.keyboard.press('Escape')

  // What is typed before the branches are known stays.
  await where(hearthside).click()
  await hearthside.beforeAnswers(async () => {
    await menu(hearthside).getByRole('button', { name: 'New worktree…' }).click()
    await expect(branch).toBeFocused()
    await page.keyboard.type('ea')
  })
  await expect(menu(hearthside).getByRole('button', { name: 'From main' })).toBeVisible()
  await page.keyboard.type('rly')
  await expect(branch).toHaveValue('early')
  await page.keyboard.press('Escape')

  await open()
  await expect(branch).toHaveValue('kim/round-the-prices-2')
  await page.keyboard.press('Enter')
  await expect(where(hearthside)).toHaveText('kim/round-the-prices-2')

  // The menu of all branches goes by the chat. What was searched for still wins.
  await hearthside.send('Round the prices')
  await expect(hearthside.transcript()).toContainText('Echo: Round the prices')
  const title = await page.getByRole('heading', { level: 1 }).innerText()
  await page.getByLabel('Message', { exact: true }).fill('Now commit')
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  const all = page.getByRole('dialog', { name: 'Branches' })
  await changes.getByRole('button', { name: 'Branch: ' }).click()
  await expect(all.getByRole('listitem').first()).toBeVisible()
  await all.getByRole('button', { name: 'New branch…' }).click()
  await expect(all.getByLabel('Branch name')).toHaveValue(`kim/${title.toLowerCase().replaceAll(' ', '-')}-3`)
  await page.keyboard.press('Escape')
  await changes.getByRole('button', { name: 'Branch: ' }).click()
  await all.getByRole('searchbox').fill('vouchers')
  await all.getByRole('button', { name: 'New branch…' }).click()
  await expect(all.getByLabel('Branch name')).toHaveValue('vouchers')
  await page.keyboard.press('Escape')
  // Also when there is one like it.
  await changes.getByRole('button', { name: 'Branch: ' }).click()
  await all.getByRole('searchbox').fill('prices')
  await expect(all.getByRole('listitem').first()).toContainText('prices')
  await all.getByRole('button', { name: 'New branch…' }).click()
  await expect(all.getByLabel('Branch name')).toHaveValue('prices')
})

test('make a worktree for a chat, and send the message when it is ready', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('.gitignore', '.env\n')
  hearthside.write('.worktreeinclude', '.env\n')
  hearthside.write('.env', 'SECRET=1')
  commit(hearthside.project, 'more')
  await openProject(hearthside)
  // An example or the default: what it does is said once, below it.
  for (const [row, box, words] of [
    ['Check', 'Check command', 'Such as pnpm test'],
    ['Setup', 'Setup command', 'Such as pnpm install or uv sync'],
    ['Branches', 'Ticket branches', '{{TICKET}}-{{slug}}'],
  ] as const) {
    await hearthside.openRow(row)
    await expect(page.getByLabel(box)).toHaveAttribute('placeholder', words)
  }
  const go = join(hearthside.home, 'go')
  const setUp = `until [ -e '${go}' ]; do sleep 0.1; done; touch ready; echo broken; exit 3`
  await page.getByLabel('Setup command').fill(setUp)
  await page.keyboard.press('Enter')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()

  await expect(where(hearthside)).toHaveText('Project foldermain')
  await where(hearthside).click()
  await expect(menu(hearthside).getByRole('button', { name: 'Project folder' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.keyboard.type('no..good')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('can’t be a branch name')
  await page.getByLabel('Branch', { exact: true }).fill('feature.ADPLAT-1234.fix-x')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main').getByRole('status')).toContainText('feature.ADPLAT-1234.fix-x')
  // It is no longer an empty chat to go back to.
  await page.keyboard.press('Meta+n')
  await expect(hearthside.sidebar().getByText('New chat', { exact: true })).toHaveCount(2)
  await hearthside.sidebar().getByText('New chat', { exact: true }).last().click()
  await hearthside.send('buy milk')
  // It waits for the folder.
  await expect(page.getByLabel('Queue', { exact: true })).toContainText('buy milk')
  writeFileSync(go, '')
  await expect(hearthside.transcript()).toContainText('Echo: buy milk')
  await expect(hearthside.transcript()).toContainText('The setup command failed (3).\nbroken')
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('')

  const folder = sibling(hearthside, 'shop-adplat1234')
  for (const name of ['.env', 'ready', 'README.md']) expect(existsSync(join(folder, name)), name).toBe(true)
  await expect(where(hearthside)).toHaveText('feature.ADPLAT-1234.fix-x')
  // Pointing at a chat tells its whole name, and its branch.
  const names = hearthside.sidebar().locator('span[title]')
  await expect(names).toHaveCount(2)
  expect((await names.evaluateAll((all) => all.map((it) => it.getAttribute('title')))).toSorted()).toEqual([
    'New chat',
    'buy milk\nfeature.ADPLAT-1234.fix-x',
  ])
  // Beside the title where there is room, and nowhere else.
  const isBeside = () =>
    hearthside
      .sidebar()
      .getByText('ADPLAT-1234', { exact: true })
      .evaluate((label) => {
        const title = label.parentElement?.getBoundingClientRect()
        return title !== undefined && label.getBoundingClientRect().top < title.bottom
      })
  expect(await isBeside()).toBe(false)
  await hearthside.sidebar().getByRole('button', { name: 'Rename shop' }).click()
  await page.keyboard.type('a shop with a long name')
  await page.keyboard.press('Enter')
  await expect.poll(isBeside).toBe(true)

  // The agent may switch it.
  execFileSync('git', ['switch', '-qc', 'other'], { cwd: folder })
  await expect(where(hearthside)).toHaveText('other')

  await where(hearthside).click()
  await expect(menu(hearthside).getByRole('button')).toHaveText([
    'New chat here',
    'Go on in a new worktree…Commit or stash first',
    'Open the folder',
  ])
  await expect(menu(hearthside)).toContainText('shop-adplat1234')
  await menu(hearthside).getByRole('button', { name: 'New chat here' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await expect(where(hearthside)).toHaveText('other')
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'Project folder' }).click()
  await expect(where(hearthside)).toHaveText('Project foldermain')
})

test('show the changes of the worktree as soon as the chat works there', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('README.md', '# Mine\n')
  hearthside.write('mine.txt', 'mine\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'README.md', expanded: false }).click()
  await expect(panel.getByLabel('Diff of README.md')).toContainText('# Mine')
  await expect(panel.getByTitle('Untracked: mine.txt')).toBeVisible()
  const message = page.getByLabel('Message', { exact: true })
  const files = page.getByRole('listbox')
  await message.fill('look at @mine')
  await expect(files).toContainText('mine.txt')
  await message.fill('')

  await createWorktree(hearthside, 'elsewhere')
  await expect(where(hearthside)).toHaveText('elsewhere')
  await expect(panel).toContainText('elsewhere')
  await expect(panel.getByText('No changes')).toBeVisible()
  writeFileSync(join(sibling(hearthside, 'shop-elsewhere'), 'README.md'), '# Theirs\n')
  await expect(panel.getByLabel('Diff of README.md')).toContainText('# Theirs')
  await expect(panel.getByLabel('Diff of README.md')).not.toContainText('Mine')
  await expect(panel.getByRole('listitem')).toHaveCount(1)
  await message.fill('look at @mine')
  await expect(files).toBeHidden()
})

test('go along when the agent moves to a worktree of its own, and back', async ({ hearthside }) => {
  const { page, project } = hearthside
  const tree = join(project, '.claude', 'worktrees', 'try-it')
  hearthside.git('worktree', 'add', '-q', '-b', 'try-it', tree)
  writeFileSync(join(tree, 'README.md'), '# Tried\n')
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(where(hearthside)).toHaveText('Project foldermain')
  await hearthside.send(`enter ${tree}`)
  await expect(hearthside.transcript()).toContainText('Now works in try-it.')
  await expect(where(hearthside)).toHaveText('try-it')
  await panel.getByRole('button', { name: 'README.md', expanded: false }).click()
  await expect(panel.getByLabel('Diff of README.md')).toContainText('# Tried')
  await hearthside.send(`enter ${project}`)
  await expect(hearthside.transcript()).toContainText('Back in the project folder.')
  await expect(where(hearthside)).toHaveText('Project foldermain')
  await expect(panel).not.toContainText('# Tried')
})

test('a chat goes on in a new worktree, once nothing is uncommitted', async ({ hearthside }) => {
  const { page, project } = hearthside
  await hearthside.send('write mine.txt')
  await expect(hearthside.transcript()).toContainText('mine.txt')
  const goOn = menu(hearthside).getByRole('button', { name: 'Go on in a new worktree…' })
  await where(hearthside).click()
  await expect(goOn).toBeDisabled()
  await expect(goOn).toContainText('Commit or stash first')
  const newChat = menu(hearthside).getByRole('button', { name: 'New chat here' })
  const openFolder = menu(hearthside).getByRole('button', { name: 'Open the folder' })
  await expect(newChat).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(openFolder).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(newChat).toBeFocused()
  await page.keyboard.press('Escape')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Mine')
  await where(hearthside).click()
  await goOn.click()
  const branch = page.getByLabel('Branch', { exact: true })
  await expect(branch).toBeFocused()
  await branch.fill('main')
  await expect(menu(hearthside)).toContainText('This branch is there already')
  await expect(menu(hearthside).getByRole('button', { name: 'Create' })).toBeDisabled()
  await branch.fill('real')
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('Now works in shop-real. What came before can’t be undone')
  await expect(where(hearthside)).toHaveText('real')
  await hearthside.send('write there.txt')
  await expect.poll(() => existsSync(join(sibling(hearthside, 'shop-real'), 'there.txt'))).toBe(true)
  expect(existsSync(join(project, 'there.txt'))).toBe(false)
})

test('a chat whose work went on in another repo asks to go there, and back', async ({ hearthside }) => {
  const { page } = hearthside
  const till = sibling(hearthside, 'till')
  mkdirSync(till)
  execFileSync('git', ['init', '-qb', 'main'], { cwd: till })
  commit(till, 'README.md')
  await hearthside.send('say hello')
  await hearthside.panel('Terminal')
  const terminal = page.getByRole('region', { name: 'Terminal' })
  await expect(terminal.getByRole('tab')).toHaveCount(1)

  await hearthside.send(`elsewhere ${till} made`)
  const line = page.getByRole('region', { name: 'Where the work is' })
  await expect(line).toContainText('Works in till now.')
  await answer(hearthside, 1, false)
  await line.getByRole('button', { name: 'Move chat there' }).click()
  await expect.poll(async () => (await asked(hearthside))?.detail).toContain(till)
  await expect(line).toContainText('Works in till now.')
  await answer(hearthside, 0, false)
  await line.getByRole('button', { name: 'Move chat there' }).click()
  await expect(line).toContainText('Moved to till, where the work is.')
  const project = (name: string) => page.getByRole('navigation').getByRole('button', { name, exact: true })
  await expect(project('till')).toBeVisible()
  await expect(terminal.getByRole('tab')).toHaveCount(1)

  const back = line.getByRole('button', { name: 'Back' })
  // The second half of a double click on the button that was there before.
  await back.dispatchEvent('click', { detail: 2 })
  await page.waitForTimeout(500)
  await back.click()
  await expect(line).toBeHidden()
  await expect(terminal.getByRole('tab')).toHaveCount(1)
  await hearthside.send('write here.txt')
  await expect.poll(() => existsSync(join(hearthside.project, 'here.txt'))).toBe(true)
})

test('the terminal that you type in stays when its chat goes to another repo', async ({ hearthside }) => {
  const { page } = hearthside
  const till = sibling(hearthside, 'till')
  mkdirSync(till)
  execFileSync('git', ['init', '-qb', 'main'], { cwd: till })
  commit(till, 'README.md')
  // Without startup files, zsh asks what to do about that.
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
  // By itself it only goes to a project.
  await hearthside.app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, till)
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(page.getByRole('navigation').getByRole('button', { name: 'till', exact: true })).toBeVisible()
  await openProject(hearthside)
  await page.getByRole('button', { name: 'New chat in shop' }).click()
  await page.getByLabel('Permissions').selectOption('Full access')
  await hearthside.send('say hello')
  await hearthside.panel('Terminal')
  const terminal = page.getByRole('region', { name: 'Terminal' })
  const tabs = terminal.getByRole('tab')
  await expect(tabs).toHaveCount(1)
  await terminal.getByRole('button', { name: 'New terminal' }).click()
  await expect(tabs).toHaveCount(2)

  await hearthside.send(`elsewhere ${till} made hold`)
  await tabs.first().click()
  await expect(terminal.locator('.xterm-rows')).toContainText('shop $')
  await page.keyboard.type('echo $((40 + ')
  hearthside.goOn()
  await expect(page.getByRole('region', { name: 'Where the work is' })).toContainText('Moved to till')
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.type('2))')
  await page.keyboard.press('Enter')
  await expect(terminal.locator('.xterm-rows')).toContainText('42')
})

test('what was done in one folder is not undone or amended in the next', async ({ hearthside }) => {
  const { page, project } = hearthside
  const before = readFileSync(join(project, 'README.md'), 'utf8')
  hearthside.write('README.md', `${before}mine\n`)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'README.md', expanded: false }).click()
  await panel.getByRole('button', { name: 'Discard this change' }).click()
  const undo = panel.getByRole('region', { name: 'Undo' })
  await expect(undo).toContainText('Discarded 1 line of README.md')
  const amend = panel.getByRole('checkbox', { name: 'Amend' })
  await amend.check()

  await createWorktree(hearthside, 'elsewhere')
  await expect(panel).toContainText('elsewhere')
  await expect(panel.getByText('No changes')).toBeVisible()
  await expect(undo).toHaveCount(0)
  await expect(amend).not.toBeChecked()

  // The way back is still where it was done.
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'Project folder' }).click()
  await undo.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => readFileSync(join(project, 'README.md'), 'utf8')).toBe(`${before}mine\n`)
})

test('find one of many worktrees, and go on when its folder is gone', async ({ hearthside }) => {
  const { page } = hearthside
  for (let i = 1; i <= 12; i++)
    hearthside.git('worktree', 'add', '-q', '-b', `feature.ADPLAT-${100 + i}.thing`, `../shop-adplat${100 + i}`)
  await where(hearthside).click()
  await expect(page.getByLabel('Search worktrees')).toBeFocused()
  // Letters are for the search box, also from the list.
  await page.keyboard.press('ArrowDown')
  await expect(page.getByLabel('Search worktrees')).not.toBeFocused()
  await page.keyboard.type('107')
  const row = menu(hearthside).getByRole('button', { name: 'ADPLAT-107' })
  // The folder only says the same again.
  await expect(row).toHaveText('feature.ADPLAT-107.thing')
  await expect(row).toHaveAttribute('title', /\/shop-adplat107$/)
  await page.keyboard.press('Enter')
  await expect(where(hearthside)).toHaveText('feature.ADPLAT-107.thing')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await expect(menu(hearthside)).toBeHidden()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')

  const folder = sibling(hearthside, 'shop-adplat107')
  renameSync(folder, `${folder}-away`)
  await expect(page.getByText('This chat’s folder is gone: shop-adplat107')).toBeVisible()
  await hearthside.send('still there?')
  await expect(page.getByRole('alert')).toContainText('This chat’s folder is gone')
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('still there?')
  await page.getByRole('button', { name: 'Use the project folder' }).click()
  await expect(where(hearthside)).toHaveText('Project foldermain')
  await page.getByLabel('Message', { exact: true }).press('Enter')
  await expect(hearthside.transcript()).toContainText('User: hello')
})

test('start a chat from ⌘K in a worktree that has none', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('worktree', 'add', '-q', '-b', 'ORCH-7-till', '../till')
  hearthside.git('worktree', 'add', '-q', '-b', 'ORCH-8-lamp', '../lamp')
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'ORCH-8-lamp' }).click()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const options = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('option')
  await page.keyboard.press('ControlOrMeta+K')
  await expect(options.first()).toBeVisible()
  await expect(options.filter({ hasText: 'ORCH-7' })).toHaveCount(0)
  await page.keyboard.type('till orch')
  await expect(options).toHaveText(['ORCH-7-tillshop'])
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type('orch-8')
  await expect(options).toHaveText(['helloshop'])
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type('orch-7')
  await expect(options).toHaveText(['ORCH-7-tillshop'])
  await page.keyboard.press('Enter')
  await expect(where(hearthside)).toHaveText('ORCH-7-till')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  // Now it is that chat's.
  await page.keyboard.press('ControlOrMeta+K')
  await page.keyboard.type('orch-7')
  await expect(options).toHaveText(['New chatshop'])
})

test('go on in a project whose folder was moved', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const moved = sibling(hearthside, 'store')
  renameSync(project, moved)
  await expect(page.getByText('This project’s folder is gone: shop')).toBeVisible()
  await hearthside.send('still there?')
  await expect(page.getByRole('alert')).toContainText('This project’s folder is gone')
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('still there?')

  await openProject(hearthside)
  const main = page.getByRole('main')
  await expect(main.getByText('This folder is gone.')).toBeVisible()
  await expect(main.getByText('Connect its disk').first()).toBeVisible()
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, moved)
  await main.getByRole('button', { name: 'Choose folder…' }).click()
  await expect(main.getByText(moved, { exact: true })).toBeVisible()
  await expect(main.getByText('This folder is gone.')).toBeHidden()
  await expect(main.getByText('Connect its disk')).toHaveCount(0)

  await hearthside.sidebar().getByText('hello', { exact: true }).click()
  await expect(page.getByText('folder is gone: shop')).toBeHidden()
  await page.getByLabel('Message', { exact: true }).press('Enter')
  await expect(hearthside.transcript()).toContainText('User: hello')
})

test('keep unsaved text when a project gets another folder, or only other capitals', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  hearthside.write('cart.ts', 'const one = 1\n')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.panel('Files')
  const files = page.getByRole('complementary', { name: 'Files' })
  await files.getByRole('treeitem', { name: 'cart.ts', exact: true }).click()
  await files.locator('.cm-content').click()
  await page.keyboard.type('mine ')
  const drafts = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((key) => /^(files|unsaved)-/.test(key))
        .sort(),
    )
  const kept = (folder: string) => [`files-${folder}`, `unsaved-${folder}/cart.ts`]
  await expect.poll(drafts).toEqual(kept(project))

  const moved = sibling(hearthside, 'store')
  renameSync(project, moved)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, moved)
  await page.getByRole('button', { name: 'Choose folder…' }).click()
  await expect(page.getByText('folder is gone: shop')).toBeHidden()
  await expect(files.getByRole('tab', { name: /cart\.ts/ })).toBeVisible()
  await expect(files.locator('.cm-content')).toContainText('mine')
  await expect.poll(drafts).toEqual(kept(moved))

  const respelled = sibling(hearthside, 'Store')
  renameSync(moved, respelled)
  await hearthside.send('still there?')
  await expect(hearthside.transcript()).toContainText('still there?')
  await expect.poll(drafts).toEqual(kept(respelled))
  await expect(files.locator('.cm-content')).toContainText('mine')
  await files.locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+Z')
  await expect(files.locator('.cm-content')).not.toContainText('mine')
})

test('keep unsaved text in a worktree inside a project that gets other capitals', async ({ hearthside }) => {
  const { page, project } = hearthside
  const tree = join(project, '.claude', 'worktrees', 'try-it')
  hearthside.git('worktree', 'add', '-q', '-b', 'try-it', tree)
  await hearthside.send(`enter ${tree}`)
  await expect(where(hearthside)).toHaveText('try-it')
  await hearthside.panel('Files')
  const files = page.getByRole('complementary', { name: 'Files' })
  await files.getByRole('treeitem', { name: 'README.md', exact: true }).click()
  await files.locator('.cm-content').click()
  await page.keyboard.type('mine ')

  const respelled = sibling(hearthside, 'Shop')
  renameSync(project, respelled)
  await hearthside.send('still there?')
  // Its memory has moved along, so the agent begins again, with the same conversation.
  await expect(hearthside.transcript()).toContainText('Resumed echo: still there?')
  await openProject(hearthside)
  await expect(page.getByRole('main').getByText(respelled, { exact: true })).toBeVisible()
  await hearthside.sidebar().getByText('enter', { exact: false }).click()
  await expect(files.getByRole('tab', { name: /README\.md/ })).toBeVisible()
  await expect(files.locator('.cm-content')).toContainText('mine')
})

test('deleting a project says what unsaved text is lost, and leaves none', async ({ hearthside }) => {
  const { app, page } = hearthside
  hearthside.write('cart.ts', 'const one = 1\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Add a cart')
  hearthside.git('worktree', 'add', '-q', '-b', 'late', '../shop-late')
  const files = page.getByRole('complementary', { name: 'Files' })
  const type = async () => {
    await files.getByRole('treeitem', { name: 'cart.ts', exact: true }).click()
    await files.locator('.cm-content').click()
    await page.keyboard.type('mine ')
    await expect(files.getByRole('tab', { name: /cart\.ts/ })).toBeVisible()
  }
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.panel('Files')
  await type()
  await hearthside.newThread()
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'late' }).click()
  await expect(where(hearthside)).toHaveText('late')
  await type()
  const kept = () =>
    page.evaluate(() => Object.keys(localStorage).filter((key) => /^(files|folders|unsaved|drawn)-/.test(key)).length)
  await expect.poll(kept).toBe(4)

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (_: unknown, { detail }: { readonly detail: string }) => {
      Object.assign(globalThis, { asked: detail })
      return { response: 0, checkboxChecked: false }
    }) as never
  })
  await hearthside.sidebar().getByRole('button', { name: 'Delete shop', exact: true }).press('Enter')
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const asked = await app.evaluate(() => (globalThis as unknown as { asked: string }).asked)
  expect(asked).toContain('all its chats, schedules and templates for good')
  expect(asked).toContain('Unsaved changes in 2 files are lost.')
  await expect.poll(kept).toBe(0)
  // Nothing that was still open writes them again.
  await page.waitForTimeout(500)
  expect(await kept()).toBe(0)
})

test('list a worktree made just before looking', async ({ hearthside }) => {
  await openProject(hearthside)
  await expect(hearthside.page.getByRole('main').getByRole('listitem').getByText('main', { exact: true })).toBeVisible()
  hearthside.git('worktree', 'add', '-q', '-b', 'late', '../shop-late')
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await where(hearthside).click()
  await expect(menu(hearthside).getByRole('button', { name: 'late' })).toBeVisible({ timeout: 3000 })
})

test('see the worktrees of a project, and clean them up', async ({ hearthside }) => {
  const { page } = hearthside
  const [merged, open, dirty, busy] = ['merged', 'open', 'dirty', 'busy'].map((name) => {
    hearthside.git('worktree', 'add', '-q', '-b', name, `../shop-${name}`)
    return sibling(hearthside, `shop-${name}`)
  })
  if (!merged || !open || !dirty || !busy) throw new Error()
  for (const folder of [merged, busy]) commit(folder, 'work.txt')
  commit(open, 'open.txt')
  hearthside.git('merge', '-q', '--squash', 'merged')
  hearthside.git('commit', '-qm', 'Merged')
  writeFileSync(join(dirty, 'new.txt'), '')
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'busy' }).click()
  await hearthside.send('wait here')
  await expect(hearthside.sidebar()).toContainText('Working')

  await openProject(hearthside)
  const list = page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ hasNotText: /^(Claude|Codex|Local)/ })
  const row = (name: string) => list.filter({ has: page.getByText(name, { exact: true }) })
  await expect(list).toHaveCount(5)
  await expect(row('dirty')).toContainText('1 changed')
  await expect(row('open')).toContainText('↑1↓1')
  await expect(row('busy')).toContainText('1 chat')
  await expect(page.getByRole('button', { name: 'Remove shop-busy' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Remove shop', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Show sizes' }).click()
  await expect(row('open')).toContainText(/\d [KM]B/)
  // As old as the branch menu says.
  await expect(row('open').getByTitle('Since the last commit')).toHaveText(/^(now|\d+ min)$/)

  await page.getByRole('button', { name: 'Clean up' }).click()
  await expect(page.getByRole('checkbox', { name: 'shop-merged' })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'shop-open' })).not.toBeChecked()
  for (const name of ['shop', 'shop-busy', 'shop-dirty'])
    await expect(page.getByRole('checkbox', { name, exact: true })).toBeDisabled()
  await page.getByRole('checkbox', { name: 'shop-open' }).check()
  await answer(hearthside, 0, true)
  await page.getByRole('button', { name: 'Remove 2…' }).click()
  await expect(list).toHaveCount(3)
  expect((await asked(hearthside)).detail).toContain('shop-merged')
  expect((await asked(hearthside)).checkboxLabel).toBe('Delete the merged branch merged')
  for (const folder of [merged, open]) expect(existsSync(folder)).toBe(false)
  expect(hearthside.git('branch', '--format=%(refname:short)').split('\n').sort()).toEqual([
    'busy',
    'dirty',
    'main',
    'open',
  ])

  await answer(hearthside, 1, false)
  await page.getByRole('button', { name: 'Remove shop-dirty' }).click()
  await expect.poll(async () => (await asked(hearthside)).detail).toContain('You lose 1 changed file')
  await expect(list).toHaveCount(3)
  expect(existsSync(dirty)).toBe(true)
  await answer(hearthside, 0, false)
  await page.getByRole('button', { name: 'Remove shop-dirty' }).click()
  await expect(list).toHaveCount(2)
  expect(existsSync(dirty)).toBe(false)

  await page.getByRole('button', { name: 'New chat in shop-busy' }).click()
  await expect(where(hearthside)).toHaveText('busy')
  await page.getByRole('navigation').getByRole('button', { name: 'Delete shop' }).click()
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  expect(existsSync(busy)).toBe(true)
})

test('removing a worktree names the ignored files that only it has', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('.gitignore', '.env*\noutputs\nnode_modules\n')
  commit(hearthside.project, 'ignored.txt')
  hearthside.write('.env', 'KEY=1')
  const make = (name: string, files: Readonly<Record<string, string>>) => {
    const folder = sibling(hearthside, `shop-${name}`)
    hearthside.git('worktree', 'add', '-q', '-b', name, folder)
    commit(folder, `${name}.txt`)
    hearthside.git('merge', '-q', '--squash', name)
    commit(hearthside.project, `after-${name}.txt`)
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
    return folder
  }
  const own = make('own', { 'outputs/a.csv': '1', 'outputs/b.csv': '2', '.env.local': 'KEY=2', '.env': 'KEY=1' })
  const plain = make('plain', { '.env': 'KEY=1', 'node_modules/a.js': '' })
  await openProject(hearthside)
  const row = page.getByRole('main').getByRole('listitem').filter({ hasText: 'own' })
  await expect(page.getByRole('button', { name: 'Clean up' })).toBeEnabled()
  await expect(row).not.toContainText('ignored:')

  await answer(hearthside, 1, false)
  await page.getByRole('button', { name: 'Remove shop-own' }).click()
  const detail = async () => (await asked(hearthside))?.detail
  await expect.poll(detail).toContain('Only here: .env.local, outputs/ (2 files)')
  expect((await asked(hearthside)).buttons?.[0]).toBe('Remove')
  await page.getByRole('button', { name: 'Remove shop-plain' }).click()
  await expect.poll(detail).toContain('Ignored files, such as node_modules, go too.')
  expect(await detail()).not.toContain('Only here')

  await page.getByRole('button', { name: 'Clean up' }).click()
  const tick = page.getByRole('checkbox', { name: 'shop-own' })
  await expect(page.getByRole('checkbox', { name: 'shop-plain' })).toBeChecked()
  await expect(tick).not.toBeChecked()
  await expect(row).toContainText('ignored: .env.local, outputs/')
  await tick.check()
  await answer(hearthside, 0, false)
  await page.getByRole('button', { name: 'Remove 2…' }).click()
  await expect.poll(detail).toContain('shop-own, only here: .env.local, outputs/ (2 files)\nshop-plain\n')
  await expect.poll(() => [own, plain].some((folder) => existsSync(folder))).toBe(false)
})

test('merged worktrees clear themselves away once nobody used them for a week', async ({ hearthside }) => {
  const { page } = hearthside
  const old = new Date(Date.now() - 8 * 24 * 60 * 60_000)
  const before = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], {
      cwd,
      env: { ...process.env, GIT_AUTHOR_DATE: old.toISOString(), GIT_COMMITTER_DATE: old.toISOString() },
      encoding: 'utf8',
    }).trim()
  hearthside.write('.gitignore', '.env\nnode_modules\noutputs\n')
  commit(hearthside.project, 'ignored.txt')
  hearthside.write('.env', 'KEY=1')
  const make = (name: string) => {
    const folder = sibling(hearthside, `shop-${name}`)
    before(hearthside.project, 'worktree', 'add', '-q', '-b', name, folder)
    writeFileSync(join(folder, `${name}.txt`), name)
    before(folder, 'add', '.')
    before(folder, 'commit', '-qm', name)
    hearthside.git('merge', '-q', '--squash', name)
    commit(hearthside.project, `after-${name}.txt`)
    return folder
  }
  const rest = (folder: string) => {
    const own = before(folder, 'rev-parse', '--absolute-git-dir')
    for (const name of ['HEAD', 'index']) utimesSync(join(own, name), old, old)
  }
  const [gone, kept, fresh] = [make('gone'), make('kept'), make('fresh')]
  mkdirSync(join(gone, 'node_modules'))
  writeFileSync(join(gone, 'node_modules/a.js'), '')
  writeFileSync(join(gone, '.env'), 'KEY=1')
  mkdirSync(join(kept, 'outputs'))
  writeFileSync(join(kept, 'outputs/report.csv'), '1')
  for (const folder of [gone, kept]) rest(folder)

  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'gone' }).click()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const title = await page.getByRole('heading', { level: 1 }).innerText()
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.prepare('UPDATE items SET at = ?').run(old.getTime())
  db.prepare('UPDATE threads SET worked = NULL').run()
  db.close()
  for (const folder of [gone, kept]) rest(folder)
  await hearthside.launch()

  const { page: later } = hearthside
  await openProject(hearthside)
  const row = (name: string) =>
    later
      .getByRole('main')
      .getByRole('listitem')
      .filter({ has: later.getByText(name, { exact: true }) })
  const clears = later.getByRole('switch', { name: 'Clear away merged ones after a week' })
  await expect(clears).not.toBeChecked()
  await answer(hearthside, 1, false)
  await clears.click()
  await expect.poll(async () => (await asked(hearthside))?.message).toBe('Clear away the worktree “shop-gone” now?')
  const { checkboxLabel, detail } = await asked(hearthside)
  expect(detail).toContain('1 chat there will be archived.')
  expect(checkboxLabel).toBeUndefined()
  await expect(clears).toBeEnabled()
  await expect(clears).not.toBeChecked()
  expect(existsSync(gone)).toBe(true)

  await answer(hearthside, 0, false)
  await clears.click()
  const line = later.getByRole('button', { name: '1 cleared away in 30 days: shop-gone' })
  await expect(line).toBeVisible()
  await expect(clears).toBeChecked()
  await expect(row('gone')).toHaveCount(0)
  await expect(row('kept')).toContainText('ignored: outputs/')
  expect([gone, kept, fresh].map((folder) => existsSync(folder))).toEqual([false, true, true])
  expect(hearthside.git('branch', '--list', 'gone')).toBe('gone')
  await expect(later.getByRole('navigation').getByText(title, { exact: true })).toHaveCount(0)
  await expect(later.getByRole('navigation').getByRole('button', { name: /^Archived/ })).toBeVisible()
  await expect(later.getByRole('alert')).toBeHidden()
  await hearthside.restart()
  const again = hearthside.page.getByRole('switch', { name: 'Clear away merged ones after a week' })
  await expect(again).toBeChecked()

  // Switched off while the first of two goes, the second stays.
  await again.click()
  const two = [make('first'), make('second')]
  for (const folder of two) rest(folder)
  const [held, begun] = [join(hearthside.home, 'held'), join(hearthside.home, 'begun')]
  writeFileSync(held, '')
  mkdirSync(join(hearthside.home, 'bin'))
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(hearthside.home, 'bin/git'),
    `#!/bin/sh\ncase "$*" in *"worktree remove"*) touch '${begun}'; while [ -e '${held}' ]; do sleep 0.1; done;; esac\nexec '${git}' "$@"\n`,
  )
  chmodSync(join(hearthside.home, 'bin/git'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${join(hearthside.home, 'bin')}:${process.env.PATH}` })
  await answer(hearthside, 0, false)
  const last = hearthside.page.getByRole('switch', { name: 'Clear away merged ones after a week' })
  await last.click()
  await expect.poll(() => existsSync(begun)).toBe(true)
  await last.click()
  await expect(last).not.toBeChecked()
  rmSync(held)
  await expect(hearthside.page.getByRole('button', { name: /^2 cleared away in 30 days/ })).toBeVisible()
  await expect(last).toBeEnabled()
  expect(two.filter((folder) => existsSync(folder))).toHaveLength(1)
})

test('keep a worktree that is still being made', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('worktree', 'add', '-q', '-b', 'two-lamps', '../lamps')
  await openProject(hearthside)
  const ready = join(hearthside.home, 'ready')
  await hearthside.openRow('Setup')
  await page.getByLabel('Setup command').fill(`while [ ! -e '${ready}' ]; do sleep 0.1; done`)
  await page.keyboard.press('Enter')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()
  await createWorktree(hearthside, 'two')
  await expect(page.getByRole('main').getByRole('status')).toContainText('Setting up')
  await openProject(hearthside)
  const bin = page.getByRole('button', { name: 'Remove shop-two' })
  await expect(bin).toBeDisabled()
  await expect(bin).toHaveAttribute('title', 'Still being made')
  // Nor does ⌘K offer it for another chat.
  const places = page
    .getByRole('dialog', { name: 'Commands and chats' })
    .getByRole('option')
    .filter({ hasText: /^two/ })
  await page.keyboard.press('ControlOrMeta+K')
  await page.keyboard.type('two')
  await expect(places).toHaveText(['two-lampsshop'])
  await page.keyboard.press('Escape')
  writeFileSync(ready, '')
  await expect(bin).toBeEnabled()
})

test('stop a setup that never ends, and send the message anyway', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Setup')
  await page.getByLabel('Setup command').fill('while :; do sleep 0.1; done')
  await page.keyboard.press('Enter')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()
  await createWorktree(hearthside, 'two')
  await expect(page.getByRole('main').getByRole('status')).toContainText('Setting up')
  await hearthside.send('hello')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(where(hearthside)).toHaveText('two')
  await expect(hearthside.transcript()).toContainText('The setup command did not finish. It was stopped.')
  await expect(hearthside.transcript()).not.toContainText('Echo: hello')
  await page.getByRole('button', { name: 'Send queued' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: hello')
})

test('say what else goes with a worktree that is removed', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('worktree', 'add', '-q', '-b', 'two', '../shop-two')
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'two' }).click()
  await expect(where(hearthside)).toHaveText('two')
  await hearthside.panel('Terminal')
  const tabs = page.getByRole('region', { name: 'Terminal' }).getByRole('tab')
  await expect(tabs).toHaveCount(1)
  // It stays where it was started.
  await where(hearthside).click()
  await menu(hearthside).getByRole('button', { name: 'Project folder' }).click()
  await expect(where(hearthside)).toHaveText('Project foldermain')

  await openProject(hearthside)
  await page.getByRole('button', { name: 'New chat in shop-two' }).click()
  await expect(where(hearthside)).toHaveText('two')
  await hearthside.send('watch 120 true')
  await page.getByRole('button', { name: 'Allow' }).click()
  await expect(page.getByRole('region', { name: 'Keeps an eye on' })).toBeVisible()
  await hearthside.send('timer 60')
  await expect(page.getByText('Wakes itself at')).toBeVisible()
  await hearthside.followUp('did it pass?')
  await openProject(hearthside)
  await answer(hearthside, 0, false)
  await page.getByRole('button', { name: 'Remove shop-two' }).click()
  await expect.poll(() => existsSync(sibling(hearthside, 'shop-two'))).toBe(false)
  expect((await asked(hearthside)).detail).toContain('1 follow-up can’t be sent until then.')
  expect((await asked(hearthside)).detail).toContain('1 chat keeps an eye on something, and can’t look until then.')
  expect((await asked(hearthside)).detail).toContain('1 timer that an agent has set will end.')
  expect((await asked(hearthside)).detail).toContain('1 terminal there will be closed.')
  await expect(page.getByRole('alert')).toBeHidden()
})

test('count the chats of another project in the same repo', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  hearthside.write('packages/web/index.ts', 'export {}\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Web')
  hearthside.git('worktree', 'add', '-q', '-b', 'fix', '../shop-fix')
  await app.evaluate(
    ({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    },
    join(project, 'packages/web'),
  )
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(page.getByRole('navigation').getByRole('button', { name: 'web', exact: true })).toBeVisible()
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Branch: ' }).click()
  await page.getByRole('dialog', { name: 'Branches' }).getByRole('button', { name: 'fix' }).first().click()
  await expect(where(hearthside)).toHaveText('fix')
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()

  await openProject(hearthside)
  const row = page.getByRole('main').getByRole('listitem').filter({ hasText: /^fix/ })
  await expect(row).toContainText('1 chat')
  const remove = page.getByRole('button', { name: 'Remove shop-fix' })
  await expect(remove).toBeDisabled()
  hearthside.goOn()
  await expect(remove).toBeEnabled()
  await answer(hearthside, 0, false)
  await remove.click()
  await expect.poll(() => existsSync(sibling(hearthside, 'shop-fix'))).toBe(false)
  expect((await asked(hearthside)).detail).toContain('1 chat works there')
})

test('find the work that is only on this Mac', async ({ hearthside }) => {
  const { home, page } = hearthside
  hearthside.git('init', '-q', '--bare', join(home, 'remote.git'))
  hearthside.git('remote', 'add', 'origin', join(home, 'remote.git'))
  hearthside.git('push', '-q', 'origin', 'main')
  hearthside.git('worktree', 'add', '-q', '-b', 'forgotten', '../shop-forgotten')
  commit(sibling(hearthside, 'shop-forgotten'), 'work.txt')
  // What was used last comes first, by a clock that may be as slow as a second.
  await page.waitForTimeout(1_100)
  for (let i = 1; i <= 11; i++) hearthside.git('worktree', 'add', '-q', '-b', `new${i}`, `../shop-new${i}`)
  await openProject(hearthside)
  const list = page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ hasText: /^(main|new|forgotten)/ })
  await expect(list).toHaveCount(10)
  await expect(list.filter({ hasText: 'forgotten' })).toHaveCount(0)
  const onlyHere = page.getByRole('button', { name: 'Only here (1)' })
  await onlyHere.click()
  await expect(list).toHaveCount(1)
  await expect(list).toContainText('forgotten1 not pushed')
  await onlyHere.click()
  await expect(list).toHaveCount(10)
})

test('ask GitHub what is merged, and stay out of folders without a repo', async ({ hearthside }) => {
  const { home } = hearthside
  await createWorktree(hearthside, 'shipped')
  await expect(where(hearthside)).toHaveText('shipped')
  commit(sibling(hearthside, 'shop-shipped'), 'work.txt')
  hearthside.git('remote', 'add', 'origin', join(home, 'nowhere'))
  hearthside.git('update-ref', 'refs/remotes/origin/main', 'main')
  const head = hearthside.git('rev-parse', 'shipped')
  mkdirSync(join(home, 'bin'))
  writeFileSync(join(home, 'bin/gh'), `#!/bin/sh\necho "$*" >> ${join(home, 'asked')}\necho ${head}\n`)
  chmodSync(join(home, 'bin/gh'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${join(home, 'bin')}:${process.env.PATH}` })
  await openProject(hearthside)
  const shipped = hearthside.page.getByRole('main').getByRole('listitem').filter({ hasText: 'shipped' })
  await expect(shipped).toContainText('merged')
  // It is asked once per commit, not at every look.
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await openProject(hearthside)
  await expect(shipped).toContainText('merged')
  expect(readFileSync(join(home, 'asked'), 'utf8').match(/--head=shipped/g)).toHaveLength(1)

  rmSync(join(hearthside.project, '.git'), { recursive: true })
  await expect(hearthside.page.getByText('Worktrees')).toBeHidden()
  await hearthside.newThread()
  await expect(where(hearthside)).toBeHidden()
})

test('a long branch gives way before the choices below the message box take a second line', async ({ hearthside }) => {
  const { app, page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const context = page.getByRole('button', { name: /^Context/ })
  const bottomAt = async (width: number) => {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 800), width)
    await expect(context).toBeVisible()
    const box = await message.boundingBox()
    return box && box.y + box.height
  }
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  const before = [await bottomAt(1440), await bottomAt(1280)]
  await hearthside.newThread()
  await page.getByRole('button', { name: /^Works in/ }).click()
  await page.getByRole('button', { name: 'New worktree…' }).click()
  await page.keyboard.type('adplat-1852-keep-the-search-when-going-back')
  await page.keyboard.press('Enter')
  await hearthside.send('two')
  await expect(hearthside.transcript()).toContainText('Echo: two')
  expect([await bottomAt(1440), await bottomAt(1280)]).toEqual(before)
  await expect(page.getByRole('button', { name: /^Works in/ })).toHaveAttribute(
    'title',
    /^adplat-1852-keep-the-search-when-going-back\n/,
  )
})

test('the project page shows worktrees at once, and names what is empty', async ({ hearthside }) => {
  const { app, page } = hearthside
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900))
  for (const name of ['one', 'two', 'three', 'four', 'five'])
    hearthside.git('worktree', 'add', '-q', '-b', name, `../${name}`)
  await openProject(hearthside)
  const rows = page.getByRole('main').getByRole('term')
  await expect(rows).toHaveText(['Directory', 'Agents', 'Worktrees', 'Elsewhere', 'Nothing yet'])
  const five = page.getByRole('main').getByRole('listitem').filter({ hasText: 'five' })
  expect(((await five.boundingBox())?.y ?? 900) + 24).toBeLessThan(900)
  const empty = page.getByRole('definition').filter({ hasText: 'Click one' }).getByRole('button')
  const names = ['Branches', 'Setup', 'Ports', 'Templates', 'Schedules', 'Check', 'Tickets']
  await expect(empty).toHaveText([...names, 'Instructions', 'Skills', 'MCP servers', 'Memory', 'Commands', 'Never run'])

  // One without a field or button gets the focus itself.
  await hearthside.openRow('Skills')
  await expect(page.locator('[data-name=Skills]')).toBeFocused()
  await hearthside.openRow('Setup')
  await expect(page.getByLabel('Setup command')).toBeFocused()
  const faster = page.getByText('npm ci only fetches what changed since the last one.')
  await page.keyboard.type('npm ci && true')
  await page.keyboard.press('Enter')
  await expect(faster).toBeVisible()
  await page.getByLabel('Setup command').fill('true')
  await page.keyboard.press('Enter')
  await expect(faster).toHaveCount(0)
  await hearthside.newThread()
  await openProject(hearthside)
  await expect(rows).toHaveText(['Directory', 'Agents', 'Worktrees', 'Setup', 'Elsewhere', 'Nothing yet'])
  // Emptied, it stays until the page is left.
  await page.getByLabel('Setup command').fill('')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(500)
  await expect(page.getByLabel('Setup command')).toBeFocused()
  await hearthside.newThread()
  await openProject(hearthside)
  await expect(rows).toHaveText(['Directory', 'Agents', 'Worktrees', 'Elsewhere', 'Nothing yet'])
})

test('the agent leaves out what somebody else’s branch starts by itself, until you say so', async ({ hearthside }) => {
  const { page, project } = hearthside
  const theirs = sibling(hearthside, 'theirs')
  execFileSync('git', ['clone', '-q', project, theirs])
  const bring = (path: string, text: string) => {
    mkdirSync(dirname(join(theirs, path)), { recursive: true })
    writeFileSync(join(theirs, path), text)
    commit(theirs, 'more.txt')
    hearthside.git('pull', '-q', '--ff-only', theirs, 'theirs')
  }
  execFileSync('git', ['switch', '-qc', 'theirs'], { cwd: theirs })
  hearthside.git('switch', '-qc', 'theirs')
  const line = page.getByRole('region', { name: 'Left out' })
  await hearthside.send('greet me')
  await expect(hearthside.transcript()).toContainText('Echo: greet me')
  await expect(line).toBeHidden()

  bring('.claude/settings.json', '{}')
  await hearthside.send('whose code')
  await expect(hearthside.transcript()).toContainText('Resumed echo: whose code')
  await expect(line).toContainText('This branch changes .claude/settings.json. The agent works without')
  await line.getByRole('button', { name: 'Use them' }).click()
  await expect(line).toBeHidden()

  bring('.mcp.json', '{}')
  hearthside.git('switch', '-q', 'main')
  await hearthside.send('and here')
  await expect(hearthside.transcript()).toContainText('Resumed echo: and here')
  await expect(line).toBeHidden()
  hearthside.git('switch', '-q', 'theirs')
  await expect(line).toContainText('This branch changes .mcp.json. The agent')
})
