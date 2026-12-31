import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, type Hearthside, OPUS, SOL, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const sibling = ({ project }: Hearthside, name: string) => join(dirname(project), name)
const branchIn = (folder: string) =>
  execFileSync('git', ['branch', '--show-current'], { cwd: folder, encoding: 'utf8' }).trim()
const openProject = (hearthside: Hearthside) =>
  hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
const selected = (hearthside: Hearthside) =>
  box(hearthside).evaluate((it: HTMLTextAreaElement) => it.value.slice(it.selectionStart, it.selectionEnd))
const dialog = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'Start from a ticket' })

test('keep prompts as templates, and fill in their blanks', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Templates' }).click()
  await page.getByRole('button', { name: 'Add template' }).click()
  await page.keyboard.type('Fix a ticket')
  await page
    .getByLabel('Template message')
    .fill('Fix {{ticket}} on {{branch}} with {{clipboard}}. Look at {{where}}, then {{what to check}}. {{selection}}')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Fix a ticket' })).toBeVisible()
  await page.getByRole('button', { name: 'Back' }).click()

  await openProject(hearthside)
  await hearthside.openRow('Templates')
  await page.getByRole('button', { name: 'Add template' }).click()
  await page.keyboard.type('Only here')
  await page.getByLabel('Template message').fill('Tidy up')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Tidy up')).toBeVisible()
  await expect(page.getByText('Fix a ticket')).toBeHidden()
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()

  await hearthside.send('take the red one')
  await expect(hearthside.transcript()).toContainText('Echo: take the red one')
  await hearthside.app.evaluate(({ clipboard }) => clipboard.writeText('a {{hammer}}'))
  await hearthside.transcript().getByText('Echo: take the red one').click({ clickCount: 3 })
  await box(hearthside).click()
  await page.keyboard.type('/fix')
  await expect(page.getByRole('option', { name: 'Fix a ticket' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  const filled =
    'Fix {{ticket}} on main with a {{hammer}}. Look at {{where}}, then {{what to check}}. Echo: take the red one'
  await expect(box(hearthside)).toHaveValue(filled)
  // Nothing was sent, and Tab goes through what is left.
  await expect.poll(() => selected(hearthside)).toBe('{{ticket}}')
  await page.keyboard.type('IT-1')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  expect(await selected(hearthside)).toBe('{{where}}')
  await page.keyboard.press('Shift+Tab')
  expect(await selected(hearthside)).toBe('{{hammer}}')
  await expect(box(hearthside)).toHaveValue(filled.replace('{{ticket}}', 'IT-1'))
  await box(hearthside).fill('/only here')
  await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option')).toHaveText([
    'Only hereTidy upTemplate',
  ])
  await page.screenshot({ path: test.info().outputPath('name.png') })
  await page.keyboard.press('Enter')
  await expect(box(hearthside)).toHaveValue('Tidy up')

  await page.getByRole('button', { name: 'Save as template' }).click()
  await expect(page.getByLabel('Template message')).toHaveValue('take the red one')
  await page.getByLabel('Name', { exact: true }).fill('Red')
  await page.getByLabel('For', { exact: true }).selectOption('shop')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await hearthside.restart()
  await openProject(hearthside)
  await hearthside.answer(0)
  await hearthside.page.getByRole('button', { name: 'Delete Only here' }).click()
  await expect(hearthside.page.getByRole('button', { name: 'Delete Only here' })).toBeHidden()
  await hearthside.page.getByRole('button', { name: 'Change Red' }).click()
  await expect(hearthside.page.getByLabel('Template message')).toHaveValue('take the red one')
})

test('Enter stops at a blank of a template that is left', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Templates')
  await page.getByRole('button', { name: 'Add template' }).click()
  await page.keyboard.type('Check')
  await page
    .getByLabel('Template message')
    .fill(`Hello${'\n'.repeat(30)}Review {{file}}${'\n'.repeat(30)}and check {{what}}${'\n'.repeat(30)}Thanks`)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Change Check' })).toBeVisible()
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await box(hearthside).fill('/check')
  await expect(page.getByRole('option', { name: 'Check' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect.poll(() => selected(hearthside)).toBe('{{file}}')
  await expect.poll(() => box(hearthside).evaluate((it) => it.scrollTop)).toBeGreaterThan(100)
  await page.keyboard.type('basket.ts')
  await page.keyboard.press('Enter')
  await expect.poll(() => selected(hearthside)).toBe('{{what}}')
  // Out of sight, Enter would seem to do nothing.
  await expect.poll(() => box(hearthside).evaluate((it) => it.scrollTop)).toBeGreaterThan(700)
  await page.screenshot({ path: test.info().outputPath('blank.png') })
  await page.keyboard.press('ArrowRight')
  for (const name of ['Send', 'Compare models…']) {
    await page.getByRole('button', { name, exact: true }).click()
    await expect.poll(() => selected(hearthside)).toBe('{{what}}')
    await expect(box(hearthside)).toBeFocused()
    await page.keyboard.press('ArrowRight')
  }
  await page.keyboard.press('Meta+Enter')
  await expect.poll(() => selected(hearthside)).toBe('{{what}}')
  await expect(hearthside.transcript()).not.toContainText('Echo')
  await page.keyboard.type('the total')
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('and check the total')

  // Selected, it goes as it is.
  await box(hearthside).fill('Again {{what}}')
  await page.keyboard.press('Enter')
  await expect.poll(() => selected(hearthside)).toBe('{{what}}')
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: Again {{what}}')
})

test('start from tickets, each in a worktree of its own', async ({ hearthside }) => {
  const bin = join(hearthside.home, 'bin')
  mkdirSync(bin)
  const asked = join(hearthside.home, 'asked')
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\ncase "$1 $2" in "issue view") echo "$@" >> '${asked}'; echo '{"title":"Fix the price","body":"It is wrong"}';; *) exit 1;; esac\n`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  const { page } = hearthside

  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const tickets = dialog(hearthside).getByLabel('Tickets')
  await expect(tickets).toBeFocused()
  const issue = 'https://github.com/acme/shop/issues/12'
  await tickets.fill(`ADPLAT-7 Add a till\n${issue}\n\ntidy docs`)
  await expect(dialog(hearthside).getByRole('list', { name: 'Branches' }).getByRole('listitem')).toHaveText([
    'ADPLAT-7-add-a-till',
    '12-…',
    'tidy-docs',
  ])
  await dialog(hearthside).getByRole('button', { name: 'Start 3' }).click()
  await expect(dialog(hearthside)).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'ADPLAT-7 Add a till' })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Echo: Work on ADPLAT-7 Add a till')
  await hearthside.sidebar().getByText('#12 Fix the price').click()
  await expect(hearthside.transcript()).toContainText('It is wrong')
  expect(readFileSync(asked, 'utf8').trim()).toBe(`issue view --json=title,body -- ${issue}`)
  await hearthside.sidebar().getByText('tidy docs').click()
  await expect(hearthside.transcript()).toContainText('Echo: tidy docs')
  expect(branchIn(sibling(hearthside, 'shop-adplat7'))).toBe('ADPLAT-7-add-a-till')

  // Only filling the box, from ⌘K, with a pattern and a template of the project.
  await openProject(hearthside)
  await hearthside.openRow('Branches')
  await page.getByLabel('Ticket branches').fill('feature.{{ticket}}.{{slug}}')
  await page.keyboard.press('Enter')
  await hearthside.openRow('Templates')
  await page.getByRole('button', { name: 'Add template' }).click()
  await page.keyboard.type('Plan')
  await page.getByLabel('Template message').fill('Plan {{ticket}} on {{branch}}. Mind {{what}}.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Change Plan' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+K')
  await page.keyboard.type('start from a ticket')
  await page.keyboard.press('Enter')
  await dialog(hearthside).getByLabel('Template').selectOption('Plan')
  await dialog(hearthside).getByRole('button', { name: 'Model: Opus 5.6' }).click()
  await page.getByRole('group', { name: 'Codex' }).getByRole('menuitem').first().click()
  await page.keyboard.press('Enter')
  await expect(dialog(hearthside).getByRole('button', { name: 'Model: GPT-6-Sol' })).toBeVisible()
  await tickets.fill('add a till\nadplat-8')
  await expect(dialog(hearthside).getByRole('button', { name: 'Start 2' })).toBeDisabled()
  hearthside.git('worktree', 'add', '-q', '-b', 'feature.add-a-till', '../elsewhere')
  await dialog(hearthside).getByRole('button', { name: 'Make 2 chats' }).click()
  // What failed stays, to try again.
  await expect(dialog(hearthside).getByRole('alert')).toContainText('already open in elsewhere')
  await expect(tickets).toHaveValue('add a till')
  await page.keyboard.press('Escape')
  await hearthside.sidebar().getByText('ADPLAT-8', { exact: true }).first().click()
  await expect(box(hearthside)).toHaveValue('Plan ADPLAT-8 on feature.adplat-8. Mind {{what}}.')
  await expect(page.getByRole('button', { name: 'Model: GPT-6-Sol' })).toBeVisible()
  await expect(hearthside.transcript()).not.toContainText('Echo')
})

test('from the overview, tickets go to the project you last worked in', async ({ hearthside }) => {
  const { app, page } = hearthside
  const till = sibling(hearthside, 'till')
  mkdirSync(till)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, till)
  const project = dialog(hearthside).getByLabel('Project')
  const overview = async () => {
    await page.keyboard.press('Meta+Shift+d')
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  }
  const start = async () => {
    await page.keyboard.press('ControlOrMeta+Shift+N')
    await expect(project.locator('option:checked')).toHaveText('till')
    await page.keyboard.press('Escape')
  }
  await hearthside.sidebar().getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'till', exact: true })).toBeVisible()
  await expect(box(hearthside)).toBeFocused()
  await hearthside.send('in till')
  await expect(hearthside.transcript()).toContainText('Echo: in till')
  await overview()
  await start()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('new scratch')
  await page.keyboard.press('Enter')
  await expect(hearthside.sidebar().getByText('Scratch')).toBeVisible()
  await hearthside.send('in scratch')
  await expect(hearthside.transcript()).toContainText('Echo: in scratch')
  // Tickets need a repo, so never there.
  await start()
  await overview()
  await start()
})

test('what was chosen for tickets is kept as long as their lines are', async ({ hearthside }) => {
  const { app, page } = hearthside
  const till = sibling(hearthside, 'till')
  mkdirSync(till)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, till)
  await hearthside.sidebar().getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'till', exact: true })).toBeVisible()
  await expect(box(hearthside)).toBeFocused()
  const [tickets, project, permission] = ['Tickets', 'Project', 'Permissions'].map((name) =>
    dialog(hearthside).getByLabel(name),
  )
  if (!tickets || !project || !permission) throw new Error()
  const show = () => page.keyboard.press('ControlOrMeta+Shift+N')
  const hide = async () => {
    await page.keyboard.press('Escape')
    await expect(dialog(hearthside)).toBeHidden()
  }
  const projectIs = (name: string) => expect(project.locator('option:checked')).toHaveText(name)
  await show()
  await projectIs('till')
  await tickets.fill('tidy docs')
  await project.selectOption('shop')
  await permission.selectOption('Full access')
  await permission.selectOption('Plan first')
  await expect(permission.locator('option:checked')).toHaveText('Plan first, then Full access')
  await hide()
  await show()
  await expect(tickets).toHaveValue('tidy docs')
  await projectIs('shop')
  // Full access has to be chosen each time.
  await expect(permission.locator('option:checked')).toHaveText('Plan first, then Ask first')

  await tickets.fill('')
  await hide()
  await show()
  await projectIs('till')
  await expect(permission).toHaveValue('ask')

  // Also of the project that nobody had to choose.
  await tickets.fill('tidy docs')
  await permission.selectOption('Plan first')
  await hide()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await show()
  await projectIs('till')
  await expect(permission).toHaveValue('plan')
  // Without the old lines it begins afresh, in the project that is open.
  await tickets.press('ControlOrMeta+a')
  await tickets.press('Backspace')
  await projectIs('shop')
  await expect(permission).toHaveValue('ask')
  // What is chosen from here on is for the new ones, also when they are written again.
  await project.selectOption('till')
  await permission.selectOption('Plan first')
  await tickets.pressSequentially('fix')
  await tickets.fill('')
  await tickets.pressSequentially('fix basket')
  await projectIs('till')
  await expect(permission).toHaveValue('plan')
  await hide()
  await show()
  await projectIs('till')
  await tickets.press('ControlOrMeta+a')
  await tickets.pressSequentially('tidy docs')
  await expect(tickets).toHaveValue('tidy docs')
  await projectIs('shop')
  await expect(permission).toHaveValue('ask')
  await hide()
  await show()
  // Chosen before the old line is typed over, in this opening.
  await project.selectOption('till')
  await permission.selectOption('Plan first')
  await tickets.press('ControlOrMeta+a')
  await tickets.pressSequentially('tidy docs')
  await expect(tickets).toHaveValue('tidy docs')
  await projectIs('till')
  await expect(permission).toHaveValue('plan')
  await project.selectOption('shop')
  await page.screenshot({ path: test.info().outputPath('kept.png') })
  await dialog(hearthside).getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'tidy docs' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Build it' })).toBeVisible()
  expect(branchIn(sibling(hearthside, 'shop-tidy-docs'))).toBe('tidy-docs')
  await show()
  await expect(tickets).toHaveValue('')
  await expect(permission).toHaveValue('ask')
})

test('go on with a ticket where it was begun, or on a new branch', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('branch', 'ORCH-7-till')
  hearthside.git('worktree', 'add', '-q', '-b', 'ORCH-42-retry', '../retry')
  const tickets = dialog(hearthside).getByLabel('Tickets')
  const lines = dialog(hearthside).getByRole('list', { name: 'Branches' }).getByRole('listitem')
  const show = () => page.keyboard.press('ControlOrMeta+Shift+N')
  await expect(box(hearthside)).toBeVisible()
  await show()
  await tickets.fill('orch-42\nORCH-7 Add a till\nORCH-42 Twice\nORCH-4')
  await expect(lines).toHaveText([
    'ORCH-42-retry· worktreeNew branch',
    'ORCH-7-till· branchNew branch',
    'ORCH-42-twice',
    'ORCH-4',
  ])
  await lines.nth(1).getByRole('button', { name: 'New branch' }).click()
  await expect(lines.nth(1)).toHaveText('ORCH-7-add-a-tillNew branch')
  // Sent before it is known where the ticket is.
  await tickets.fill('ORCH-42')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside)).toBeHidden()
  await expect(hearthside.transcript()).toContainText('Echo: Work on ORCH-42')
  const where = page.getByRole('button', { name: /^Works in/ })
  await expect(where).toHaveText('ORCH-42-retry')

  await hearthside.sidebar().getByText('New chat', { exact: true }).first().click()
  await show()
  await tickets.fill('ORCH-42')
  await lines.getByRole('button', { name: 'ORCH-42-retry' }).click()
  await expect(dialog(hearthside)).toBeHidden()
  await expect(hearthside.transcript()).toContainText('Echo: Work on ORCH-42')
  await show()
  await tickets.fill('ORCH-7')
  await expect(lines).toContainText('· branch')
  await dialog(hearthside).getByRole('button', { name: 'Start', exact: true }).click()
  await expect(where).toHaveText('ORCH-7-till')
})

test('say when a ticket is in the project folder itself', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-qb', 'ORCH-5')
  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await dialog(hearthside).getByLabel('Tickets').fill('ORCH-5')
  const lines = dialog(hearthside).getByRole('list', { name: 'Branches' }).getByRole('listitem')
  await expect(lines).toHaveText(['ORCH-5· project folder'])
})

test('two tickets never share the branch that names both', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('worktree', 'add', '-q', '-b', 'ORCH-42-ORCH-43-merge', '../merge')
  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await dialog(hearthside).getByLabel('Tickets').fill('ORCH-42\nORCH-43')
  const lines = dialog(hearthside).getByRole('list', { name: 'Branches' }).getByRole('listitem')
  await expect(lines).toHaveText(['ORCH-42-ORCH-43-merge· worktreeNew branch', 'ORCH-43'])
  await dialog(hearthside).getByRole('button', { name: 'Start 2' }).click()
  await expect(dialog(hearthside)).toBeHidden()
  const where = page.getByRole('button', { name: /^Works in/ })
  await expect(where).toHaveText('ORCH-42-ORCH-43-merge')
  await hearthside.sidebar().getByText('ORCH-43', { exact: true }).first().click()
  await expect(where).toHaveText('ORCH-43')
})

test('choose what the agents of tickets may do, and full access each time', async ({ hearthside }) => {
  const { page } = hearthside
  const permission = dialog(hearthside).getByLabel('Permissions')
  const show = () => page.keyboard.press('ControlOrMeta+Shift+N')
  await page.getByLabel('Permissions').selectOption('Full access')
  await show()
  await expect(permission).toHaveValue('ask')
  await permission.selectOption('Full access')
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()
  await show()
  await expect(permission).toHaveValue('ask')
  await permission.selectOption('Edit files')
  await permission.selectOption('Plan first')
  await dialog(hearthside).getByLabel('Tickets').fill('tidy docs')
  await dialog(hearthside).getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'tidy docs' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Build it' })).toBeVisible()
  await expect(page.getByLabel('Permissions').locator('option:checked')).toHaveText('Plan first, then Edit files')
  // As the newest chat has it, but for the plan.
  await show()
  await expect(permission).toHaveValue('edit')
})

test('several tickets don’t start where their agents would change the same files', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  hearthside.write('packages/web/index.ts', 'export {}\n')
  await app.evaluate(
    ({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    },
    join(project, 'packages/web'),
  )
  await hearthside.sidebar().getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'web', exact: true })).toBeVisible()
  await expect(box(hearthside)).toBeFocused()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const [tickets, projects, permission] = ['Tickets', 'Project', 'Permissions'].map((name) =>
    dialog(hearthside).getByLabel(name),
  )
  if (!tickets || !projects || !permission) throw new Error()
  const start = dialog(hearthside).getByRole('button', { name: /^Start/ })
  const why = dialog(hearthside).getByText('all would change the same folder')
  await tickets.fill('tidy docs\nadd a till')
  await expect(start).toBeEnabled()
  await permission.selectOption('Edit files')
  await expect(why).toBeVisible()
  await expect(start).toBeDisabled()
  await page.screenshot({ path: test.info().outputPath('clash.png') })
  await tickets.press('ControlOrMeta+Enter')
  await expect(tickets).toHaveValue('tidy docs\nadd a till')
  await expect(tickets).toBeEditable()
  await expect(dialog(hearthside).getByRole('button', { name: 'Make 2 chats' })).toBeEnabled()

  // Each has a worktree there.
  await projects.selectOption('shop')
  await expect(why).toBeHidden()
  await expect(start).toBeEnabled()
  await projects.selectOption('web')
  await expect(start).toBeDisabled()
  await tickets.fill('tidy docs')
  await expect(start).toBeEnabled()
  await tickets.fill('tidy docs\nadd a till')
  await permission.selectOption('Plan first')
  await expect(why).toBeHidden()
  await start.click()
  await expect(dialog(hearthside)).toBeHidden()
  await expect(hearthside.sidebar().getByText('add a till')).toBeVisible()
})

test('close the window for tickets while the chats are being made', async ({ hearthside }) => {
  const bin = join(hearthside.home, 'bin')
  mkdirSync(bin)
  const go = join(hearthside.home, 'go')
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\necho '{"title":"Fix the price","body":""}'\n`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  const { page } = hearthside
  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await dialog(hearthside).getByLabel('Tickets').fill('https://github.com/acme/shop/issues/12')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside).getByRole('button', { name: 'Starting…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()

  // Opened again, it is still busy with the same ones, so they can't be started twice.
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await expect(dialog(hearthside).getByRole('button', { name: 'Starting…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  writeFileSync(go, '')
  await expect(hearthside.sidebar().getByText('#12 Fix the price')).toHaveCount(1)
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const tickets = dialog(hearthside).getByLabel('Tickets')
  const permission = dialog(hearthside).getByLabel('Permissions')
  await expect(tickets).toHaveValue('')

  // Once they are made, what is chosen again is for the next ones.
  rmSync(go)
  await permission.selectOption('Plan first')
  await tickets.fill('https://github.com/acme/shop/issues/13')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside).getByRole('button', { name: 'Starting…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await expect(permission).toHaveValue('plan')
  writeFileSync(go, '')
  await expect(tickets).toHaveValue('')
  await expect(permission).toHaveValue('ask')
  await permission.selectOption('Plan first')
  await tickets.pressSequentially('tidy docs')
  await expect(tickets).toHaveValue('tidy docs')
  await expect(permission).toHaveValue('plan')
})

test('an issue that GitHub doesn’t give stays in the window, and the others start', async ({ hearthside }) => {
  const bin = join(hearthside.home, 'bin')
  mkdirSync(bin)
  const online = join(hearthside.home, 'online')
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\n[ -e '${online}' ] || { echo 'error connecting to api.github.com' >&2; exit 1; }\necho '{"title":"Fix the price","body":""}'\n`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  const { page } = hearthside
  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const tickets = dialog(hearthside).getByLabel('Tickets')
  const issue = 'https://github.com/acme/shop/issues/12'
  await tickets.fill(`${issue}\ntidy docs`)
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside).getByRole('alert')).toHaveText(
    `${issue}: Couldn’t read the issue: GitHub can’t be reached.`,
  )
  // Said once, where the user is.
  await expect(page.getByRole('alert')).toHaveCount(1)
  await expect(tickets).toHaveValue(issue)
  await expect(hearthside.sidebar().getByText('tidy docs')).toHaveCount(1)
  await expect(hearthside.sidebar().getByText('#12')).toHaveCount(0)

  writeFileSync(online, '')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside)).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: '#12 Fix the price' })).toBeVisible()
})

test('says which tickets didn’t start when their window was closed meanwhile', async ({ hearthside }) => {
  const bin = join(hearthside.home, 'bin')
  mkdirSync(bin)
  const go = join(hearthside.home, 'go')
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\necho 'error connecting to api.github.com' >&2\nexit 1\n`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  const { page } = hearthside
  await expect(box(hearthside)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const issue = 'https://github.com/acme/shop/issues/12'
  await dialog(hearthside).getByLabel('Tickets').fill(`${issue}\ntidy docs`)
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(dialog(hearthside).getByRole('button', { name: 'Starting…' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()
  writeFileSync(go, '')
  await expect(hearthside.sidebar().getByText('tidy docs')).toHaveCount(1)
  await expect(page.getByRole('alert')).toHaveText(
    `Not started, but kept under Start from a ticket ⌘⇧N:\n${issue}: Couldn’t read the issue: GitHub can’t be reached.`,
  )
  await page.keyboard.press('ControlOrMeta+Shift+N')
  await expect(dialog(hearthside).getByLabel('Tickets')).toHaveValue(issue)
})

test('compare says why an agent can’t start, and ends when one is deleted', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  // Git can't have this branch next to `main`.
  await hearthside.openRow('Branches')
  await page.getByLabel('Ticket branches').fill('main/{{slug}}')
  await page.keyboard.press('Enter')
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await hearthside.compare('Fix it')
  for (const name of [OPUS, SOL]) await expect(hearthside.side(name)).toContainText('refs/heads/main')

  await page.getByRole('button', { name: `Open the chat with ${OPUS}` }).click()
  await expect(page.getByRole('button', { name: 'Compare' })).toBeVisible()
  const deleting = hearthside.sidebar().getByRole('button', { name: 'Delete New chat' })
  await deleting.first().press('Enter')
  await expect(deleting).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Compare', exact: true })).toBeHidden()
})

test('answer what an agent asks as it goes on next to the other one', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.compare('ask aside one')
  const codex = hearthside.side(SOL)
  await codex.getByRole('radio', { name: 'SQLite' }).check()
  await expect(codex.getByText('Which database?')).toHaveCount(1)
  await codex.getByRole('button', { name: 'Answer', exact: true }).click()
  await expect(codex).toContainText('Echo: SQLite')
  await expect(page.getByRole('form', { name: 'Questions' })).toHaveCount(1)
})

test('ask two agents the same, and keep one', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.compare('write ADPLAT-9')
  const [claude, codex] = [OPUS, SOL].map((name) => hearthside.side(name))
  if (!claude || !codex) throw new Error()
  for (const side of [claude, codex]) {
    await expect(side).toContainText('Wrote it.')
    await expect(side.getByRole('button', { name: /1 file/ })).toContainText('+1−0')
  }
  // Both are in front of the user, so neither is news.
  await expect(hearthside.sidebar()).not.toContainText('Unread')
  await expect(claude).toContainText('ADPLAT-9-write-claude')
  await expect(codex).toContainText('ADPLAT-9-write-codex')

  await claude.getByRole('button', { name: `Open the chat with ${OPUS}` }).click()
  await box(hearthside).fill('approve this')
  await page.getByRole('button', { name: 'Ask all' }).click()
  for (const side of [claude, codex]) await expect(side.getByRole('button', { name: 'Allow once' })).toBeVisible()
  await codex.getByRole('button', { name: 'Allow once' }).click()
  await expect(codex).toContainText('You chose accept')
  await page.keyboard.press('Meta+Shift+a')
  await expect(claude.getByRole('region', { name: 'Run this command?' })).toBeFocused()
  await claude.getByRole('button', { name: 'Allow once' }).click()
  for (const side of [claude, codex]) await expect(side).toContainText('You chose accept')
  await codex.getByRole('button', { name: /1 file/ }).click()
  await expect(page.getByRole('complementary', { name: 'Changes' })).toContainText('ADPLAT-9')
  await page.getByRole('button', { name: 'Close Changes' }).click()
  await page.getByRole('button', { name: 'Compare' }).click()

  // Keeping one archives the other at once, but its folder only goes after the usual question.
  await hearthside.app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (...args: ReadonlyArray<unknown>) => {
      Object.assign(globalThis, { asked: args.at(-1) })
      return { response: 0, checkboxChecked: false }
    }
  })
  const folders = hearthside
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .flatMap((line) => (line.startsWith('worktree ') ? [line.slice(9)] : []))
    .slice(1)
  expect(folders).toHaveLength(2)
  await codex.getByRole('button', { name: `Keep ${SOL}’s` }).click()
  await expect(box(hearthside)).toBeVisible()
  await expect
    .poll(() => hearthside.app.evaluate(() => JSON.stringify((globalThis as { asked?: unknown }).asked) ?? ''))
    .toContain('You lose 1 changed file')
  await expect(page.getByRole('button', { name: 'Compare', exact: true })).toBeHidden()
  // It is no longer one of several, so others can be chosen for it.
  await expect(page.getByRole('button', { name: 'Ask all' })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Compare models…' })).toBeVisible()
  await expect(hearthside.sidebar().getByText('Archived')).toBeVisible()
  const [first = '', second = ''] = folders
  await expect.poll(() => existsSync(first)).toBe(false)
  expect(branchIn(second)).toBe('ADPLAT-9-write-codex')
})

test('compare says nothing of changes when it can’t tell', async ({ hearthside }) => {
  // Nothing says that this is the main branch.
  hearthside.git('branch', '-m', 'trunk')
  await hearthside.compare('write ADPLAT-9')
  for (const name of [OPUS, SOL]) {
    const side = hearthside.side(name)
    await expect(side).toContainText('Wrote it.')
    await expect(side).toContainText('Nothing to compare with')
    await expect(side).not.toContainText('No changes')
  }
})

test('the address of a ticket in ⌘K leads to its chats and worktrees, or starts from it', async ({ hearthside }) => {
  const { page } = hearthside
  const address = (key: string) => `https://acme.atlassian.net/browse/${key}`
  const search = page.getByRole('combobox', { name: 'Commands and chats' })
  const options = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('option')
  const start = 'Start from this ticket⌘⇧N'
  hearthside.git('worktree', 'add', '-q', '-b', 'SHOP-12-rounding', '../rounding')
  hearthside.git('worktree', 'add', '-q', '-b', 'SHOP-1-till', '../till')
  await page.keyboard.press('Meta+k')
  // At once: the worktrees are still being read.
  await search.fill(address('SHOP-12'))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: /^Works in/ })).toHaveText('SHOP-12-rounding')
  await hearthside.send('Round it')
  await expect(hearthside.transcript()).toContainText('Echo: Round it')
  await hearthside.newThread()

  await page.keyboard.press('Meta+k')
  await search.fill(address('SHOP-12'))
  await expect(options).toHaveText(['Round itshop · SHOP-12-rounding', start])
  await search.fill(address('SHOP-1'))
  await expect(options).toHaveText(['SHOP-1-tillshop', start])
  await search.fill(address('SHOP-3'))
  await expect(options).toHaveText([start])
  await page.keyboard.press('Enter')
  await expect(dialog(hearthside).getByRole('textbox').first()).toHaveValue(address('SHOP-3'))
})

test('⌘K and what is passed on know which of two compared chats is meant', async ({ hearthside }) => {
  const { page } = hearthside
  const command = async (words: string) => {
    await page.keyboard.press('Meta+k')
    await page.keyboard.type(words)
  }
  const options = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('option')
  await hearthside.send('the older one')
  await expect(hearthside.transcript()).toContainText('Echo: the older one')
  await hearthside.newThread()
  await hearthside.send('the third one')
  await expect(hearthside.transcript()).toContainText('Echo: the third one')
  await hearthside.newThread()
  await hearthside.compare('compare us')
  for (const name of [OPUS, SOL]) await expect(hearthside.side(name)).toContainText('Echo: compare us')

  await command('chat')
  await expect(options.filter({ hasText: 'New scratch chat' })).toBeVisible()
  await expect(options.filter({ hasText: /this chat|Follow up/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  const chat = (title: string) => hearthside.sidebar().getByRole('button', { name: `Claude ${title}` })
  const passOn = async (from: string, to: string) => {
    await chat(from).click()
    await expect(hearthside.transcript()).toContainText(`Echo: ${from}`)
    await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
    await page.keyboard.type(to)
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: to })).toBeVisible()
  }
  // To another chat, it leaves the comparison as it is.
  await passOn('the older one', 'the third one')
  await expect(box(hearthside)).toHaveValue(/From the chat “the older one”/)
  await chat('compare us').click()
  await expect(hearthside.side(SOL)).toBeVisible()
  await chat('the older one').click()
  await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  await page
    .getByRole('dialog', { name: 'Pass on to' })
    .getByRole('option', { name: 'compare us' })
    .filter({ has: page.getByLabel('Claude') })
    .click()
  await expect(box(hearthside)).toHaveCount(1)
  await expect(box(hearthside)).toHaveValue(/From the chat “the older one”/)

  await page.getByRole('button', { name: 'Compare', exact: true }).click()
  await page.getByRole('button', { name: `Open the chat with ${SOL}` }).click()
  await hearthside.followUp('Look at Codex again')
  await page.getByRole('button', { name: 'Compare', exact: true }).click()
  await page.getByRole('button', { name: `Open the chat with ${OPUS}` }).click()
  await expect(box(hearthside)).toBeVisible()
  await expect(page.getByRole('region', { name: 'Follow-up' })).toBeHidden()
})

test('pass on to a new chat in the same folder, also when there is no other', async ({ hearthside }) => {
  const { page } = hearthside
  const options = page.getByRole('dialog', { name: 'Pass on to' }).getByRole('option')
  const passOn = () => page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  const where = page.getByRole('button', { name: /^Works in/ })
  await hearthside.send('look at the till')
  await expect(hearthside.transcript()).toContainText('Echo: look at the till')
  await passOn()
  await expect(options).toHaveText(['In a new chat'])
  await page.keyboard.type('till')
  // Or Enter would make a chat instead of finding one.
  await expect(options).toHaveCount(0)
  await page.keyboard.press('Meta+a')
  await page.keyboard.type('new')
  await page.screenshot({ path: test.info().outputPath('pass.png') })
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await expect(box(hearthside)).toHaveValue(/^From the chat “look at the till”:\n[\s\S]*Echo: look at the till/)
  await expect(box(hearthside)).toBeFocused()
  await expect(hearthside.transcript()).not.toContainText('Echo')
  await expect(where).toHaveText(/^Project folder/)

  await page.keyboard.press('ControlOrMeta+Shift+N')
  await dialog(hearthside).getByLabel('Tickets').fill('tidy docs')
  await dialog(hearthside).getByRole('button', { name: 'Start', exact: true }).click()
  await expect(hearthside.transcript()).toContainText('Echo: tidy docs')
  await passOn()
  await expect(options.last()).toHaveText('In a new chat')
  await options.last().click()
  await expect(box(hearthside)).toHaveValue(/^From the chat “tidy docs”/)
  await expect(where).toHaveText('tidy-docs')
})

test('comparing takes no room from the message box', async ({ hearthside }) => {
  const { page } = hearthside
  const message = await box(hearthside).boundingBox()
  const both = await page.getByRole('button', { name: 'Compare models…' }).boundingBox()
  if (!message || !both) throw new Error()
  expect(both.y).toBeGreaterThan(message.y + message.height)
})

test('compare whether the check passed too', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('git branch --show-current | grep claude')
  await page.keyboard.press('Enter')
  await hearthside.newThread()
  await hearthside.compare('write ADPLAT-9')
  await expect(hearthside.side(OPUS).getByRole('button', { name: 'Check passed' })).toBeVisible()
  await hearthside.side(SOL).getByRole('button', { name: 'Check failed' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'write ADPLAT-9' })).toBeVisible()
  await expect(hearthside.transcript().getByText('grep claude').first()).toBeInViewport()
})
