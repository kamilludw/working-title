import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FakeGh, rawPullRequest } from '../fakeGh.ts'
import { expect, type Hearthside, OPUS, SOL, test } from './harness.ts'

const dialog = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'Set aside' })
const command = async ({ page }: Hearthside, name: string) => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type(name)
  await page.keyboard.press('Enter')
}
const HIDES =
  'fetchOrders in src/orders.ts:12 hides the error of the last try: it returns [].\nSeen while reading retry().'
const notice = async (hearthside: Hearthside, title: string, text: string) => {
  const told = hearthside.transcript().getByText('Set aside. The user sees it when')
  const before = await told.count()
  await hearthside.send(`notice ${title}: ${text}`)
  await expect(told).toHaveCount(before + 1)
  await expect(hearthside.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
}

test('what the agent set aside is shown once before the chat is archived, and starts a chat', async ({
  hearthside,
}) => {
  const { app, page } = hearthside
  await page.getByLabel('Permissions').selectOption('Edit files')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('set aside')
  await expect(page.getByRole('option', { name: 'Set aside in this chat' })).toBeHidden()
  await page.keyboard.press('Escape')
  await notice(hearthside, 'fetchOrders hides the error of the last try', HIDES)
  await notice(hearthside, 'A test in retry.test.ts is still switched off', 'retry.test.ts:40 has it.skip.')
  await notice(hearthside, 'Too small', 'Nothing much.')

  await command(hearthside, 'archive this')
  const row = (title: string) => dialog(hearthside).getByRole('listitem').filter({ hasText: title })
  await expect(dialog(hearthside).getByRole('listitem')).toHaveCount(3)
  await expect(dialog(hearthside).getByRole('button', { name: 'Archive' })).toBeFocused()
  await row('fetchOrders').getByRole('button', { expanded: false }).click()
  await expect(row('fetchOrders')).toContainText('Seen while reading retry().')
  await row('fetchOrders').getByRole('button', { name: 'Copy: fetchOrders' }).click()
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(HIDES)
  await row('Too small').getByRole('button', { name: 'Delete: Too small' }).click()
  await expect(row('Too small')).toBeHidden()
  await row('fetchOrders').getByRole('button', { name: 'Start: fetchOrders' }).click()
  await expect(row('fetchOrders')).toContainText('Started')
  await expect(dialog(hearthside)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()
  await expect(hearthside.sidebar()).not.toContainText('Archived')

  // Only what is left, for as long as it is.
  await command(hearthside, 'set aside in')
  await expect(dialog(hearthside).getByRole('listitem')).toHaveText([/still switched off/])
  await dialog(hearthside).getByRole('button', { name: 'Close' }).click()
  await command(hearthside, 'archive this')
  await expect(hearthside.sidebar()).toContainText('Archived')
  await expect(dialog(hearthside)).toBeHidden()

  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude fetchOrders hides/ })
    .click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(HIDES)
  await expect(page.getByLabel('Permissions')).toHaveValue('edit')
  await expect(page.getByRole('button', { name: /^Works in/ })).toContainText('fetchorders-hides')
  await expect(hearthside.transcript()).not.toContainText('Seen while reading')
})

test('Finish shows it before the question about the worktree', async ({ hearthside }) => {
  const { app, home, page, project } = hearthside
  await page.getByRole('button', { name: /^Works in/ }).click()
  await page.getByRole('button', { name: 'New worktree…' }).click()
  await page.keyboard.type('prices')
  await page.keyboard.press('Enter')
  await hearthside.send('write two.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await notice(hearthside, 'Next', 'Look at next.ts:1.')
  const folder = join(dirname(project), 'shop-prices')
  hearthside.git('-C', folder, 'add', '.')
  hearthside.git('-C', folder, 'commit', '-qm', 'Prices')
  hearthside.git('merge', '-q', '--squash', 'prices')
  hearthside.git('commit', '-qm', 'Prices (#12)')
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  const gitHub = new FakeGh(join(home, 'bin'), {
    pullRequests: [rawPullRequest({ headRefName: 'prices', state: 'MERGED' })],
  })
  await app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await hearthside.app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => {
      Object.assign(globalThis, { hasAsked: true })
      return { response: 0, checkboxChecked: false }
    }
  })
  const hasAsked = () => hearthside.app.evaluate(() => Object.hasOwn(globalThis, 'hasAsked'))
  await hearthside.page.keyboard.press('Meta+Shift+d')
  const finish = hearthside.page.getByRole('button', { name: 'Finish write two.txt' })
  await finish.click()
  await expect(dialog(hearthside).getByRole('listitem')).toHaveText([/Next/])
  await dialog(hearthside).getByRole('button', { name: 'Cancel' }).click()
  await expect(finish).toBeFocused()
  expect(await hasAsked()).toBe(false)
  await finish.click()
  await expect.poll(() => existsSync(folder)).toBe(false)
  expect(await hasAsked()).toBe(true)
  await expect(dialog(hearthside)).toBeHidden()
})

test('entries that would have the same branch each start a chat', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  hearthside.git('branch', 'fetchorders-hides-the-error-of-the-last')
  const titleOf = (end: string) => `fetchOrders hides the error of the last ${end}`
  for (const end of ['try', 'timeout', 'page']) await notice(hearthside, titleOf(end), 'src/orders.ts:12')
  await command(hearthside, 'set aside in')
  const start = async (end: string) => {
    const row = dialog(hearthside)
      .getByRole('listitem')
      .filter({ hasText: titleOf(end) })
    await row.getByRole('button', { name: 'Start' }).click()
    await expect(row).toContainText('Started')
  }
  await start('try')
  await start('timeout')
  await dialog(hearthside).getByRole('button', { name: 'Close' }).click()

  // One that names only tickets gives nothing for what has none.
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Branches')
  await page.getByLabel('Ticket branches').fill('kim/{{ticket}}')
  await page.keyboard.press('Enter')
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello' }).click()
  await command(hearthside, 'set aside in')
  await start('page')
  await dialog(hearthside).getByRole('button', { name: 'Close' }).click()

  const made = () => hearthside.git('worktree', 'list', '--porcelain').match(/(?<=refs\/heads\/)\S*fetchorders\S*/g)
  const name = 'fetchorders-hides-the-error-of-the-last'
  await expect.poll(made).toEqual([`${name}-2`, `${name}-3`, `kim/${name}`])
})

test('an entry starts where it was seen, also once the chat has moved to another repo', async ({ hearthside }) => {
  const { app, page, project } = hearthside
  const till = join(dirname(project), 'till')
  mkdirSync(till)
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=Kim', '-c', 'user.email=kim@example.com', ...args], { cwd: till })
  git('init', '-qb', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'First')
  await notice(hearthside, 'Prices round wrongly', 'src/pay.ts:12')
  await notice(hearthside, 'Tax is missing', 'src/tax.ts:7')
  await hearthside.send(`elsewhere ${till} made`)
  const line = page.getByRole('region', { name: 'Where the work is' })
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await line.getByRole('button', { name: 'Move chat there' }).click()
  await expect(line).toContainText('Moved to till, where the work is.')
  // The first message there comes after what the agent is told about the move.
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Resumed echo')
  await notice(hearthside, 'The till beeps twice', 'beep.ts:3')
  await command(hearthside, 'set aside in')
  for (const title of ['Prices round wrongly', 'The till beeps twice']) {
    const row = dialog(hearthside).getByRole('listitem').filter({ hasText: title })
    await row.getByRole('button', { name: 'Start' }).click()
    await expect(row).toContainText('Started')
  }
  const made = (branches: string) => branches.match(/\S*(prices|till)-\S*/g)
  await expect.poll(() => made(hearthside.git('branch'))).toEqual(['prices-round-wrongly'])
  await expect.poll(() => made(`${git('branch')}`)).toEqual(['the-till-beeps-twice'])

  // Its project is gone, so it can only be copied.
  await dialog(hearthside).getByRole('button', { name: 'Close' }).click()
  await hearthside.sidebar().getByRole('button', { name: 'Delete shop', exact: true }).click()
  await expect(hearthside.sidebar().getByRole('region', { name: 'shop' })).toBeHidden()
  await command(hearthside, 'set aside in')
  await expect(dialog(hearthside).getByRole('listitem')).toHaveText([/Tax is missing/])
  await expect(dialog(hearthside).getByRole('button', { name: 'Copy: Tax is missing' })).toBeVisible()
  await expect(dialog(hearthside).getByRole('button', { name: 'Start' })).toBeHidden()
})

test('an entry about the other repo starts there, also from the turn that took the chat along', async ({
  hearthside,
}) => {
  const { app, page, project } = hearthside
  const till = join(dirname(project), 'till')
  mkdirSync(till)
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=Kim', '-c', 'user.email=kim@example.com', ...args], { cwd: till })
  git('init', '-qb', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'First')
  // By itself a chat only goes to a project.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, till)
  await page.getByRole('button', { name: 'Add project' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'till', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'New chat in shop' }).click()
  await page.getByLabel('Permissions').selectOption('Full access')
  await hearthside.send(`elsewhere ${till} beep.ts notice`)
  await expect(page.getByRole('region', { name: 'Where the work is' })).toContainText('Moved to till')
  await command(hearthside, 'archive this')
  const row = dialog(hearthside).getByRole('listitem').filter({ hasText: 'See beep.ts' })
  await row.getByRole('button', { name: 'Start' }).click()
  await expect(row).toContainText('Started')
  const made = (branches: string) => branches.match(/see-beep\S*/g) ?? []
  await expect
    .poll(() => ({ shop: made(hearthside.git('branch')), till: made(`${git('branch')}`) }))
    .toEqual({ shop: [], till: ['see-beep-ts'] })
})

test('merging a fork and keeping one of several show what the others set aside', async ({ hearthside }) => {
  const { page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const compare = async (text: string) => {
    await box.fill(text)
    await page.getByRole('button', { name: 'Compare models…' }).click()
    await page.keyboard.press('Meta+Enter')
  }
  const sees = async (titles: ReadonlyArray<string>, goOn: string) => {
    await expect(dialog(hearthside).getByRole('listitem')).toContainText(titles)
    await dialog(hearthside).getByRole('button', { name: goOn, exact: true }).click()
  }
  const told = (name: string) => hearthside.side(name).getByText('Set aside. The user sees it when')
  await hearthside.answer(1)

  await compare('notice Rounding: src/pay.ts:12')
  for (const name of [OPUS, SOL]) await expect(told(name)).toBeVisible()
  const keep = hearthside.side(OPUS).getByRole('button', { name: `Keep ${OPUS}’s` })
  await keep.click()
  await sees(['Rounding'], 'Cancel')
  await expect(keep).toBeFocused()
  await expect(hearthside.side(SOL)).toBeVisible()
  // Shown once is enough.
  await keep.click()
  await expect(box).toBeVisible()
  await expect(hearthside.sidebar()).toContainText('Archived')

  await compare('Go on')
  for (const name of [OPUS, SOL]) await expect(hearthside.side(name)).toContainText('Go on')
  const merge = hearthside.side(SOL).getByRole('button', { name: `Merge ${SOL}’s into` })
  await expect(merge).toBeEnabled()
  await hearthside
    .side(SOL)
    .getByRole('button', { name: `Open the chat with ${SOL}` })
    .click()
  await notice(hearthside, 'Tax', 'src/tax.ts:7')
  await page.getByRole('button', { name: 'Compare', exact: true }).click()
  await merge.click()
  await sees(['Tax'], 'Merge')
  await expect(hearthside.transcript()).toContainText(`Merged from the fork with ${SOL}`)
  // What the chat that stays set aside itself is seen when it goes.
  await command(hearthside, 'archive this')
  await sees(['Rounding'], 'Archive')
})

test('the overview stays at a chat whose archiving is cancelled', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.newThread()
  await hearthside.send('two')
  await expect(hearthside.transcript()).toContainText('Echo: two')
  await notice(hearthside, 'Next', 'Look at next.ts:1.')
  await page.keyboard.press('Meta+Shift+d')
  const row = (title: string) => page.locator('[data-chat]').filter({ hasText: title }).locator('[data-open]')
  await expect(row('two')).toBeFocused()
  await page.keyboard.press('Meta+Backspace')
  await dialog(hearthside).getByRole('button', { name: 'Cancel' }).click()
  await expect(row('two')).toBeFocused()
})
