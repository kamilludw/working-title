import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkRun, checksOf, FakeGh, PASSED, rawPullRequest } from '../fakeGh.ts'
import { expect, type Hearthside, test } from './harness.ts'

const page = ({ page }: Hearthside) => page.getByRole('main')
const group = (hearthside: Hearthside, name: string) => page(hearthside).getByRole('region', { name, exact: true })
const chat = (hearthside: Hearthside, title: string) =>
  page(hearthside).getByRole('listitem').filter({ hasText: title })
const open = (hearthside: Hearthside, title: string) =>
  chat(hearthside, title).getByRole('button', { name: new RegExp(`${title} shop`) })
const show = async (hearthside: Hearthside) => {
  await hearthside.page.keyboard.press('Meta+Shift+d')
  await expect(page(hearthside).getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
}
const heading = (hearthside: Hearthside, title: string) =>
  hearthside.page.getByRole('heading', { level: 1, name: title })

test('a chat whose agent tries again says so, there and in the overview', async ({ hearthside }) => {
  await hearthside.send('retry')
  const words = 'Claude is busy, trying again (3 of 10)'
  await expect(page(hearthside).getByRole('status').filter({ hasText: words })).toBeVisible()
  await show(hearthside)
  await expect(group(hearthside, 'Working')).toContainText(words)
})

test('see what every chat does, and answer it there', async ({ hearthside }) => {
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  for (const title of ['approve two', 'ask three', 'wait four']) {
    await hearthside.newThread()
    await hearthside.send(title)
    await expect(heading(hearthside, title)).toBeVisible()
  }
  await show(hearthside)
  await expect(group(hearthside, 'Needs you').getByRole('listitem')).toHaveCount(2)
  await expect(group(hearthside, 'Working')).toContainText('wait four')
  await expect(group(hearthside, 'Earlier')).toContainText('Echo: one')
  await expect(open(hearthside, 'approve two')).toContainText('shop · main')

  // By how long they wait, and with the cards of the chat.
  await group(hearthside, 'Needs you').getByRole('button', { name: 'Allow once' }).click()
  await expect(chat(hearthside, 'approve two')).toContainText('You chose accept')
  await expect(group(hearthside, 'Needs you').getByRole('listitem')).toHaveCount(1)
  await expect(open(hearthside, 'approve two')).toBeFocused()
  await group(hearthside, 'Needs you').getByRole('button', { name: 'Skip' }).click()
  await expect(group(hearthside, 'Needs you')).toBeHidden()
  await expect(group(hearthside, 'Unread').getByRole('listitem')).toHaveCount(2)

  // What the folder has that its base hasn't.
  hearthside.write('new.ts', 'one\ntwo\n')
  await open(hearthside, 'one').click()
  await show(hearthside)
  await expect(chat(hearthside, 'one')).toContainText('1 file+2−0')
})

test('see which chats have a message that was never sent', async ({ hearthside }) => {
  const { page: window } = hearthside
  const box = window.getByLabel('Message', { exact: true })
  const row = (title: string) => hearthside.sidebar().getByRole('button', { name: `Claude ${title}` })
  for (const title of ['one', 'approve two']) {
    if (title !== 'one') await hearthside.newThread()
    await hearthside.send(title)
    await expect(heading(hearthside, title)).toBeVisible()
  }
  await expect(row('approve two')).toContainText('Needs you')
  await box.fill('not yet')
  await row('one').click()
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await box.fill('\nAnd then\nthis')
  // Not in the chat that is open: there it is in sight.
  await expect(row('one')).not.toContainText('Unsent message')
  await show(hearthside)
  await expect(row('one')).toContainText('Unsent message')
  await expect(group(hearthside, 'Earlier')).toContainText('Unsent: And then')
  await expect(group(hearthside, 'Earlier')).not.toContainText('Echo: one')
  // Whatever else there is to say goes first.
  await expect(row('approve two')).toContainText('Needs you')
  await expect(group(hearthside, 'Needs you')).not.toContainText('Unsent')

  await open(hearthside, 'one').click()
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: And then')
  await show(hearthside)
  await expect(chat(hearthside, 'one')).toContainText('Echo: And then')
  await expect(hearthside.sidebar()).not.toContainText('Unsent message')
})

test('see which chats have queued messages that wait for you', async ({ hearthside }) => {
  const { page: window } = hearthside
  const row = hearthside.sidebar().getByRole('button', { name: 'Claude hold' })
  await hearthside.send('hold')
  await expect(window.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await hearthside.send('First of all\nthis')
  await hearthside.send('Second')
  await window.getByRole('button', { name: 'Stop', exact: true }).click()
  const send = window.getByRole('button', { name: 'Send queued' })
  await expect(hearthside.transcript()).toContainText('Stopped.')
  await expect(row).not.toContainText('wait for you')
  await show(hearthside)
  await expect(row).toContainText('2 messages wait for you')
  await expect(group(hearthside, 'Earlier')).toContainText('2 messages wait: First of all')
  await open(hearthside, 'hold').click()
  await send.click()
  await expect(hearthside.transcript()).toContainText('Echo: Second')
  await show(hearthside)
  await expect(row).not.toContainText('wait for you')
  await expect(chat(hearthside, 'hold')).toContainText('Echo: Second')
})

test('answer there what an agent asks as it goes on', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  await hearthside.send('ask aside')
  await expect(card).toBeVisible()
  await show(hearthside)
  const row = group(hearthside, 'Needs you').getByRole('listitem')
  // Only the card says what it asks.
  await expect(row.getByText('Which database?')).toHaveCount(1)
  await card.getByRole('radio', { name: 'SQLite' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(card.getByRole('radio', { name: 'Postgres' })).toBeChecked()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await card.getByRole('button', { name: 'Answer', exact: true }).click()
  await expect(card).toHaveCount(0)
  await expect(group(hearthside, 'Needs you')).toBeHidden()
  await expect(open(hearthside, 'ask aside')).toBeFocused()
  await open(hearthside, 'ask aside').click()
  await expect(hearthside.transcript()).toContainText('Echo: Which database?')

  await hearthside.newThread()
  await hearthside.send('ask aside')
  await expect(card).toBeVisible()
  await show(hearthside)
  await card.getByRole('button', { name: 'Skip' }).click()
  await expect(group(hearthside, 'Needs you')).toBeHidden()
  await expect(group(hearthside, 'Unread')).toContainText('Echo: Decide that yourself.')
})

test('a question stays under “Needs you” once its agent has finished', async ({ hearthside }) => {
  const row = () => hearthside.sidebar().getByRole('button', { name: 'Claude ask aside one' })
  const badge = () => hearthside.app.evaluate(({ app }) => app.dock?.getBadge())
  await hearthside.send('ask aside one')
  await expect(hearthside.transcript()).toContainText('Answer when you like.')
  await expect(hearthside.page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await expect(row()).toContainText('Needs you')
  await expect.poll(badge).toBe('1')

  await hearthside.restart()
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  await expect(row()).toContainText('Needs you')
  await show(hearthside)
  await expect(group(hearthside, 'Needs you')).toContainText('Answer when you like.')
  await expect(group(hearthside, 'Needs you').getByText('Which database?')).toBeVisible()
  await page.keyboard.press('Meta+Shift+a')
  await expect(heading(hearthside, 'ask aside one')).toBeVisible()
  await expect(card).toBeFocused()

  await show(hearthside)
  await chat(hearthside, 'ask aside one').getByRole('button', { name: 'Archive' }).click()
  await expect(group(hearthside, 'Needs you')).toBeHidden()
  await expect.poll(badge).toBe('')

  for (const button of ['Answer', 'Skip']) {
    await hearthside.newThread()
    await hearthside.send('ask aside one')
    await expect(hearthside.transcript()).toContainText('Answer when you like.')
    await show(hearthside)
    await expect(group(hearthside, 'Needs you').getByRole('listitem')).toHaveCount(1)
    if (button === 'Answer') await card.getByRole('radio', { name: 'SQLite' }).check()
    await card.getByRole('button', { name: button, exact: true }).click()
    await expect(group(hearthside, 'Needs you')).toBeHidden()
    await expect.poll(badge).toBe('')
  }
})

test('questions with the same id in two chats have their own answers', async ({ hearthside }) => {
  await hearthside.send('ask one')
  await expect(heading(hearthside, 'ask one')).toBeVisible()
  await hearthside.newThread()
  await hearthside.send('ask two')
  await expect(heading(hearthside, 'ask two')).toBeVisible()
  await show(hearthside)
  await expect(group(hearthside, 'Needs you').getByRole('listitem')).toHaveCount(2)
  const answers = (title: string) => chat(hearthside, title).getByRole('textbox')
  await answers('ask one').first().fill('mine')
  await expect(answers('ask one').first()).toHaveValue('mine')
  await expect(answers('ask two').first()).toHaveValue('')
})

test('go through the chats with the keyboard', async ({ hearthside }) => {
  const { page } = hearthside
  for (const title of ['one', 'two', 'three']) {
    if (title !== 'one') await hearthside.newThread()
    await hearthside.send(title)
    await expect(hearthside.transcript()).toContainText(`Echo: ${title}`)
  }
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await expect(open(hearthside, 'three')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(open(hearthside, 'two')).toBeFocused()
  await page.keyboard.press('p')
  await expect(chat(hearthside, 'two').getByRole('button', { name: 'Unpin two' })).toBeVisible()
  await page.keyboard.press('Meta+Backspace')
  await expect(chat(hearthside, 'two')).toBeHidden()
  await expect(open(hearthside, 'one')).toBeFocused()
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(heading(hearthside, 'three')).toBeVisible()
  // It starts where the user was.
  await show(hearthside)
  await expect(open(hearthside, 'three')).toBeFocused()
})

test('the pull requests of all branches, with one question', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'))
  hearthside.git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  const failing = { commits: checksOf([checkRun('unit', 'FAILURE')]) }
  gitHub.set({ pullRequests: [rawPullRequest({ ...failing, reviewDecision: 'CHANGES_REQUESTED' })] })
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await hearthside.newThread()
  await hearthside.page.getByRole('button', { name: /^Works in/ }).click()
  await hearthside.page.getByRole('button', { name: 'New worktree…' }).click()
  await hearthside.page.keyboard.type('prices')
  await hearthside.page.keyboard.press('Enter')
  await hearthside.send('two')
  await expect(hearthside.transcript()).toContainText('Echo: two')
  hearthside.write('long.txt', 'line\n'.repeat(340))
  await show(hearthside)
  const button = chat(hearthside, 'one').getByRole('button', {
    name: 'Pull request 12, checks fail, changes requested',
  })
  await expect(button).toHaveText('#12changes requested')
  // In a small window the chat's title needs the room.
  const words = button.getByText('changes requested')
  await expect(words).toBeVisible()
  const resize = (width: number) =>
    hearthside.app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 800), width)
  await resize(640)
  await expect(words).toBeHidden()
  await resize(1200)
  await expect(words).toBeVisible()
  // An open chat asks for its own branch.
  const asks = () => gitHub.calls().filter(({ input }) => input.includes('fragment Brief') && input.includes('$b1'))
  expect(asks()).toHaveLength(1)
  // As a rebase does.
  hearthside.git('checkout', '-q', '--detach')
  await expect(button).toBeHidden()
  hearthside.git('checkout', '-q', 'basket')
  await expect(button).toBeVisible()
  await expect(open(hearthside, 'two')).toContainText('shop · prices')
  expect(asks()).toHaveLength(1)
  await button.click()
  await expect(hearthside.page.getByRole('complementary', { name: 'Pull request' })).toBeVisible()
  await expect(heading(hearthside, 'one')).toBeVisible()
  // After a while elsewhere the old answer is there at once, and is asked for again.
  await hearthside.send('slow')
  await expect(hearthside.transcript()).toContainText('Done at last.')
  await show(hearthside)
  await expect(button).toBeVisible()
  await expect.poll(() => asks().length).toBe(2)
})

test('a pull request that turns green makes its chat unread, once', async ({ hearthside }) => {
  const passed = (state: string | null) => ({ commits: checksOf([checkRun('unit', state)]) })
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), { pullRequests: [rawPullRequest(passed(null))] })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(page.getByRole('button', { name: 'Pull request #12, checks run' })).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  gitHub.set({ pullRequests: [rawPullRequest(passed('SUCCESS'))] })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('heading', { name: 'Unread' })).toBeVisible({ timeout: 60_000 })
  await page.getByRole('main').getByText('hello').first().click()
  await expect(hearthside.transcript()).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await expect(page.getByRole('heading', { name: 'Earlier' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Unread' })).toBeHidden()
})

test('finish a chat whose pull request was merged', async ({ hearthside }) => {
  const { app, home, project } = hearthside
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.newThread()
  await hearthside.page.getByRole('button', { name: /^Works in/ }).click()
  await hearthside.page.getByRole('button', { name: 'New worktree…' }).click()
  await hearthside.page.keyboard.type('prices')
  await hearthside.page.keyboard.press('Enter')
  await hearthside.send('write two.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  const folder = join(dirname(project), 'shop-prices')
  hearthside.git('-C', folder, 'add', '.')
  hearthside.git('-C', folder, 'commit', '-qm', 'Prices')
  hearthside.git('merge', '-q', '--squash', 'prices')
  hearthside.git('commit', '-qm', 'Prices (#12)')
  hearthside.git('checkout', '-qb', 'basket')
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  const merged = (headRefName: string, number: number) => rawPullRequest({ headRefName, number, state: 'MERGED' })
  const gitHub = new FakeGh(join(home, 'bin'), { pullRequests: [merged('prices', 12), merged('basket', 13)] })
  await app.close()
  await hearthside.launch({ PATH: gitHub.path })
  // Until then, shortcuts do nothing.
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  const answer = (response: number) =>
    hearthside.app.evaluate(({ dialog }, response) => {
      dialog.showMessageBox = async (...args: ReadonlyArray<unknown>) => {
        const asked = args.at(-1) as Electron.MessageBoxOptions
        Object.assign(globalThis, { asked })
        return { response, checkboxChecked: asked.checkboxChecked ?? false }
      }
    }, response)
  const asked = () =>
    hearthside.app.evaluate(() => (globalThis as unknown as { asked?: Electron.MessageBoxOptions }).asked)
  // Not while it has something to come back for.
  await hearthside.followUp('did the prices change?')
  await show(hearthside)
  const finish = chat(hearthside, 'write two.txt').getByRole('button', { name: 'Finish write two.txt' })
  await expect(chat(hearthside, 'one').getByRole('button', { name: 'Finish one' })).toBeVisible()
  await expect(finish).toBeHidden()
  await open(hearthside, 'write two.txt').click()
  await hearthside.page.getByRole('button', { name: 'Delete follow-up' }).click()
  await hearthside.panel('Files')
  await hearthside.page.getByRole('tree').getByText('two.txt').click()
  const editor = hearthside.page.locator('.cm-content')
  await editor.press('Meta+ArrowUp')
  await hearthside.page.keyboard.type('MINE')
  await expect(editor).toContainText('MINE')
  await hearthside.panel('Files')
  await show(hearthside)
  await answer(1)
  await finish.click()
  await expect.poll(async () => (await asked())?.message).toBe('Finish “write two.txt”?')
  expect((await asked())?.detail).toContain('removes its worktree “shop-prices”')
  expect((await asked())?.checkboxLabel).toBe('Delete the merged branch prices')
  expect((await asked())?.detail).toContain('You lose 1 file with unsaved text.')
  expect((await asked())?.buttons?.[0]).toBe('Lose Them and Finish')
  await expect(finish).toBeEnabled()
  await expect(finish).toBeFocused()
  expect((await asked())?.detail).not.toContain('Branches stay')
  expect(existsSync(folder)).toBe(true)
  const drafts = () =>
    hearthside.page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('unsaved-')).length)
  await expect.poll(drafts).toBe(1)

  await answer(0)
  await finish.click()
  await expect(chat(hearthside, 'write two.txt')).toBeHidden()
  expect(existsSync(folder)).toBe(false)
  expect(await drafts()).toBe(0)
  expect(hearthside.git('branch', '--list', 'prices')).toBe('')
  await expect(open(hearthside, 'one')).toBeFocused()
  // Its branch is gone, but still leads to it.
  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('prices')
  await expect(hearthside.page.getByRole('option').first()).toContainText('write two.txt')
  await hearthside.page.keyboard.press('Escape')
  await expect(open(hearthside, 'one')).toBeFocused()

  // In the project folder there is nothing to ask, here from the panel.
  await answer(1)
  await chat(hearthside, 'one').getByRole('button', { name: 'Pull request 13, merged' }).click()
  const panel = hearthside.page.getByRole('complementary', { name: 'Pull request' })
  await panel.getByRole('button', { name: 'Finish' }).click()
  await expect(page(hearthside).getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  await expect(page(hearthside)).toContainText('No chats yet.')
  expect(existsSync(project)).toBe(true)
})

test('stay fast with 200 chats', async ({ hearthside }) => {
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const columnsOf = (table: string) =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name }) => `${name}`)
  const threads = columnsOf('threads').filter((name) => !['id', 'title'].includes(name))
  const add = db.prepare(
    `INSERT INTO threads (id, title, ${threads.join(', ')}) SELECT ?, ?, ${threads.join(', ')} FROM threads LIMIT 1`,
  )
  const items = columnsOf('items').filter((name) => !['seq', 'threadId'].includes(name))
  const say = db.prepare(
    `INSERT INTO items (threadId, ${items.join(', ')}) SELECT ?, ${items.join(', ')} FROM items
     WHERE threadId = (SELECT threadId FROM items LIMIT 1)`,
  )
  for (let at = 0; at < 200; at++) {
    add.run(`copy-${at}`, `Copy ${at}`)
    say.run(`copy-${at}`)
  }
  db.close()
  await hearthside.launch()
  await expect(hearthside.transcript()).toContainText('Echo: one')
  const before = Date.now()
  await show(hearthside)
  await expect(page(hearthside).getByRole('listitem')).toHaveCount(201)
  expect(Date.now() - before).toBeLessThan(3_000)
  await hearthside.page.keyboard.press('End')
  await expect(page(hearthside).getByRole('listitem').last()).toBeInViewport()
  await expect(page(hearthside).getByRole('listitem').last()).toContainText('Echo: one')
})

test('export a chat to a file and to the clipboard', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  const file = join(home, 'one.md')
  const saveTo = (file: string) =>
    app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async (...args: ReadonlyArray<unknown>) => {
        const seen = args.at(-1) as { defaultPath: string }
        return { canceled: false, filePath: seen.defaultPath === 'one.md' ? file : '' }
      }
      dialog.showErrorBox = (title) => {
        Object.assign(globalThis, { told: title })
      }
    }, file)
  const dialog = page.getByRole('dialog', { name: 'Export this chat' })
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('export this')
  await page.keyboard.press('Enter')
  // It can't be written there: the user can choose another place.
  await saveTo(join(home, 'nowhere', 'one.md'))
  await dialog.getByRole('button', { name: 'Save…' }).click()
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { told?: string }).told)).toBe('Not saved')
  await saveTo(file)
  await dialog.getByRole('button', { name: 'Save…' }).click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(() => existsSync(file) && readFileSync(file, 'utf8'))
    .toContain('# one\n\n## You\n\none\n\n## Agent')
  expect(readFileSync(file, 'utf8')).toContain('Echo: one')

  await page.keyboard.press('Meta+k')
  await page.keyboard.type('export this')
  await page.keyboard.press('Enter')
  await dialog.getByRole('switch', { name: 'Full output' }).check()
  await dialog.getByRole('button', { name: 'Copy' }).click()
  await expect(dialog).toBeHidden()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain('Echo: one')
})

test('follow up on a chat from there', async ({ hearthside }) => {
  const { app, page: window } = hearthside
  for (const title of ['one', 'two']) {
    if (title === 'two') await hearthside.newThread()
    await hearthside.send(title)
    await expect(hearthside.transcript()).toContainText(`Echo: ${title}`)
  }
  await show(hearthside)
  await app.evaluate(({ Menu }) => {
    Menu.prototype.popup = function (options) {
      this.items.find((item) => item.label === 'Follow Up…')?.click()
      options?.callback?.()
    }
  })
  const form = window.getByRole('dialog', { name: 'Follow up' })
  await open(hearthside, 'one').click({ button: 'right' })
  await expect(form.getByRole('heading')).toHaveText('Follow up in “one”')
  await window.keyboard.press('Escape')
  await expect(form).toBeHidden()
  await expect(open(hearthside, 'one')).toBeFocused()

  await window.keyboard.press('Meta+k')
  await window.keyboard.type('follow up')
  await expect(window.getByRole('option', { name: 'Follow up in “one”…' })).toBeVisible()
  await window.keyboard.press('Enter')
  await form.getByLabel('Message').fill('Look again')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toBeHidden()
  await open(hearthside, 'one').click()
  await expect(window.getByRole('region', { name: 'Follow-up' })).toContainText('Look again')
})

test('go back and forward, but indent in the editor', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('one')
  await expect(heading(hearthside, 'one')).toBeVisible()
  await hearthside.newThread()
  await hearthside.send('two')
  await expect(heading(hearthside, 'two')).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await expect(heading(hearthside, 'shop')).toBeVisible()
  await page.keyboard.press('Meta+[')
  await expect(heading(hearthside, 'two')).toBeVisible()
  await page.keyboard.press('Meta+[')
  await expect(heading(hearthside, 'one')).toBeVisible()
  await page.keyboard.press('Meta+]')
  await page.keyboard.press('Meta+]')
  await expect(heading(hearthside, 'shop')).toBeVisible()

  // What is behind a dialog stays.
  await page.keyboard.press('Meta+k')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Meta+[')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(heading(hearthside, 'shop')).toBeVisible()

  await page.keyboard.press('Meta+[')
  await expect(heading(hearthside, 'two')).toBeVisible()
  await hearthside.panel('Files')
  const panel = page.getByRole('complementary', { name: 'Files' })
  await panel.getByRole('treeitem', { name: 'README.md' }).click()
  const editor = panel.locator('.cm-content')
  await expect(editor).toBeFocused()
  await page.keyboard.press('Meta+]')
  await expect(editor).toHaveText('  # Shop')
  await page.keyboard.press('Meta+[')
  await expect(editor).toHaveText('# Shop')
  await expect(heading(hearthside, 'two')).toBeVisible()
})

test('find a pull request from there', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'))
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  gitHub.set({
    pullRequests: [rawPullRequest()],
    inbox: {
      toReview: [],
      mine: [{ number: 12, title: 'Add a basket', isDraft: false, author: { login: 'ana' }, commits: checksOf([]) }],
      assigned: [],
    },
  })
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  // The newest chat is of no project.
  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('New scratch chat')
  await hearthside.page.keyboard.press('Enter')
  await expect(hearthside.sidebar()).toContainText('Scratch')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await show(hearthside)
  await hearthside.page.keyboard.press('Meta+Shift+p')
  await expect(hearthside.page.getByPlaceholder('Find a pull request in shop')).toBeFocused()
  await expect(hearthside.page.getByRole('dialog').getByRole('option')).toHaveCount(1)
  await hearthside.page.keyboard.press('Enter')
  await expect(heading(hearthside, 'shop')).toBeVisible()
  const panel = hearthside.page.getByRole('complementary', { name: 'Pull request' })
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
})

test('a pull request with conflicts has no tick', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    pullRequests: [rawPullRequest({ mergeable: 'CONFLICTING', commits: PASSED })],
  })
  hearthside.git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await show(hearthside)
  const button = chat(hearthside, 'one').getByRole('button', { name: 'Pull request 12, conflicts, checks passed' })
  await expect(button).toHaveText('#12conflicts')
  await expect(button).toHaveAttribute('title', 'Add a basket\nConflicts')
  await expect(button.locator('svg')).toHaveClass(/text-bad/)
})

test('a small window leaves titles their room beside pull requests', async ({ hearthside }) => {
  const titles = ['ADPLAT-1852 Keep the search', 'ADPLAT-1853 Sort prices']
  const branches = ['adplat-1852-keep-search', 'adplat-1853-sort-prices']
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    pullRequests: branches.map((headRefName, at) =>
      rawPullRequest({
        headRefName,
        number: 466 + at,
        state: at === 0 ? 'OPEN' : 'MERGED',
        commits: checksOf([checkRun('unit', 'FAILURE')]),
      }),
    ),
  })
  hearthside.git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  for (const [at, title] of titles.entries()) {
    if (at > 0) await hearthside.newThread()
    await hearthside.page.getByRole('button', { name: /^Works in/ }).click()
    await hearthside.page.getByRole('button', { name: 'New worktree…' }).click()
    await hearthside.page.keyboard.type(branches[at] ?? '')
    await hearthside.page.keyboard.press('Enter')
    await hearthside.send(`write ${title}`)
    await expect(hearthside.transcript()).toContainText('Wrote it.')
  }
  await show(hearthside)
  const finish = page(hearthside).getByRole('button', { name: `Finish write ${titles[1]}` })
  await expect(finish).toBeVisible()
  await expect(chat(hearthside, titles[0] ?? '')).toContainText('1 file')
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(760, 800))
  const title = open(hearthside, titles[0] ?? '').getByText(titles[0] ?? '')
  await expect.poll(async () => (await title.boundingBox())?.width).toBeGreaterThan(150)
  await expect(title).toHaveAttribute('title', /\nshop · adplat-/)
  // Finish says as much.
  await expect(page(hearthside).getByText('merged', { exact: true })).toBeHidden()
  await expect(finish).toBeVisible()
})

test('a stopped chat keeps its title beside all that its row can have', async ({ hearthside }) => {
  const branch = 'ADPLAT-1852-keep-search'
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    pullRequests: [rawPullRequest({ headRefName: branch, number: 466, reviewDecision: 'CHANGES_REQUESTED' })],
  })
  hearthside.git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { app, page: window } = hearthside
  await expect(window.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await window.getByRole('button', { name: /^Works in/ }).click()
  await window.getByRole('button', { name: 'New worktree…' }).click()
  await window.keyboard.type(branch)
  await window.keyboard.press('Enter')
  const title = 'Keep the search when going back'
  await hearthside.send(`write ${title}`)
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  const [folder = ''] = /\/\S+(?=.*\[ADPLAT)/.exec(hearthside.git('worktree', 'list')) ?? []
  for (let at = 0; at < 11; at++) writeFileSync(join(folder, `${at}.ts`), 'const a = 1\n'.repeat(130))
  await hearthside.send('limit 3600')
  await expect(window.getByRole('region', { name: 'Plan limit' })).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Tickets')
  const address = window.getByLabel('Ticket address')
  await address.fill('https://example.atlassian.net/browse/{{TICKET}}')
  await address.press('Enter')
  await show(hearthside)
  const row = chat(hearthside, title)
  await expect(row).toContainText('12 files+1431')
  await expect(row).toContainText('ADPLAT-1852')
  await expect(row).toContainText('#466')
  await expect(row.getByRole('button', { name: /^Continue at/ })).toBeVisible()
  const text = open(hearthside, title).getByText(title)
  for (const width of [1300, 1250, 1200, 1150, 1100, 1050]) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 800), width)
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width)
    expect((await text.boundingBox())?.width, `in a window of ${width}`).toBeGreaterThan(90)
  }
})

test('it starts at a question that is new, else where you were', async ({ hearthside }) => {
  const { page: window } = hearthside
  for (const title of ['one', 'two', 'three']) {
    if (title !== 'one') await hearthside.newThread()
    await hearthside.send(title)
    await expect(hearthside.transcript()).toContainText(`Echo: ${title}`)
  }
  await show(hearthside)
  await expect(open(hearthside, 'three')).toBeFocused()
  const ask = async (title: string) => {
    await window.keyboard.press('Meta+n')
    await expect(heading(hearthside, 'New chat')).toBeVisible()
    await hearthside.send(title)
    await expect(hearthside.sidebar().getByRole('button', { name: `Claude ${title}` })).toContainText('Needs you')
  }
  // The page had the focus on “three” by itself.
  await open(hearthside, 'one').click()
  await ask('ask four')
  await show(hearthside)
  await expect(open(hearthside, 'ask four')).toBeFocused()
  await expect(group(hearthside, 'Needs you')).toBeInViewport()

  // Seen, but not answered.
  await window.keyboard.press('End')
  await expect(open(hearthside, 'one')).toBeFocused()
  await window.keyboard.press('Enter')
  await expect(heading(hearthside, 'one')).toBeVisible()
  await show(hearthside)
  await expect(open(hearthside, 'one')).toBeFocused()

  await ask('approve five')
  // Also where it doesn't fit below the other one.
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 420))
  await show(hearthside)
  await expect(open(hearthside, 'approve five')).toBeFocused()
  await expect(chat(hearthside, 'approve five').getByRole('button', { name: 'Decline' })).toBeInViewport()
})
