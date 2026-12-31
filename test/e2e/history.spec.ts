import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { addCommits } from '../commits.ts'
import { FakeGh, rawPullRequest } from '../fakeGh.ts'
import { expect, type Hearthside, OPUS, SOL, test, withBreakableGit } from './harness.ts'

const changes = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Changes' })
const files = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Files' })
const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const commit = (hearthside: Hearthside, subject: string, written: Readonly<Record<string, string>> = {}) => {
  for (const [path, text] of Object.entries(written)) hearthside.write(path, text)
  hearthside.git('add', '.')
  hearthside.git('commit', '-q', '--allow-empty', '-m', subject)
  return hearthside.git('rev-parse', 'HEAD')
}
const withRemote = (hearthside: Hearthside) => {
  const remote = join(hearthside.home, 'acme', 'shop.git')
  execFileSync('git', ['init', '-q', '--bare', remote])
  hearthside.git('remote', 'add', 'origin', remote)
  hearthside.git('push', '-qu', 'origin', 'main')
}

test('look through the commits of the branch, and comment on one', async ({ hearthside }) => {
  const { page } = hearthside
  withRemote(hearthside)
  hearthside.git('tag', 'v1.0')
  hearthside.git('checkout', '-qb', 'basket')
  const hash = commit(hearthside, 'Add a basket\n\nPeople want to buy more than one thing.', {
    'src/basket.ts': 'export const basket = []\n',
    'README.md': '# Shop\n\nWith a basket.\n',
  })
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  const commits = panel.getByRole('list', { name: 'Commits' }).getByRole('listitem')
  await expect(commits).toHaveCount(2)
  await expect(commits.nth(0)).toContainText(hash.slice(0, 7))
  await expect(commits.nth(0)).toContainText('basket')
  await expect(commits.nth(0).getByRole('img', { name: 'Not pushed' })).toBeVisible()
  await expect(commits.nth(1)).toContainText('v1.0')
  await expect(commits.nth(1).getByRole('img', { name: 'Not pushed' })).toBeHidden()

  // From the keyboard, there and back.
  const back = panel.getByRole('button', { name: 'History', exact: true }).last()
  await commits.nth(0).getByRole('button').press('Enter')
  await expect(back).toBeFocused()
  await back.press('Enter')
  await expect(commits.nth(0).getByRole('button')).toBeFocused()

  await commits.nth(0).getByRole('button').click()
  const shown = panel.getByRole('article', { name: 'Commit' })
  await expect(shown.getByRole('heading', { name: 'Add a basket' })).toBeVisible()
  await expect(shown).toContainText('People want to buy more than one thing.')
  await expect(shown.getByRole('button', { name: 'Open on GitHub' })).toBeHidden()
  await shown.getByRole('button', { name: 'Copy the hash' }).click()
  expect(await hearthside.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(hash)
  await shown.getByRole('button', { name: 'basket.ts' }).click()
  await panel.locator('.cm-lineNumbers .cm-gutterElement', { hasText: /^1$/ }).click()
  await page.keyboard.type('Why not a set?')
  await panel.getByRole('button', { name: 'Send to chat' }).click()
  await expect(message(hearthside)).toHaveValue(
    new RegExp(`src/basket\\.ts:1 \\(in ${hash.slice(0, 7)}\\)[^]*Why not a set\\?`),
  )

  await back.click()
  // What the agent commits meanwhile is there at once.
  await expect(commits).toHaveCount(2)
  commit(hearthside, 'Fill the basket')
  await expect(commits).toHaveCount(3)
})

test('a window that stays open overnight knows that it is another day', async ({ hearthside }) => {
  const { page } = hearthside
  await page.clock.install()
  await page.reload()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const times = hearthside.transcript().locator('time')
  await expect(times).toHaveText([/^\d+:\d\d/, /^\d+:\d\d/])
  commit(hearthside, 'Fill the basket')
  hearthside.write('README.md', '# Put away\n')
  hearthside.git('stash')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: /^Stashes/ }).click()
  await expect(panel.getByRole('region', { name: 'Stashes' })).toContainText('now')
  await page.clock.fastForward('24:00:00')
  await expect(times).toHaveText([/\d{4}.*\d+:\d\d/, /\d{4}.*\d+:\d\d/])
  await expect(panel.getByRole('region', { name: 'Stashes' })).toContainText('1 d')
  await panel.getByRole('button', { name: 'History' }).click()
  const commits = panel.getByRole('list', { name: 'Commits' }).getByRole('listitem')
  await expect(commits.first()).toContainText('1 d')
  await page.clock.fastForward('24:00:00')
  await expect(commits.first()).toContainText('2 d')
  await commits.first().getByRole('button').click()
  const shown = panel.getByRole('article', { name: 'Commit' })
  await expect(shown).toContainText('2 d')
  await page.clock.fastForward('24:00:00')
  await expect(shown).toContainText('3 d')
})

test('go from a hash in a reply to its commit', async ({ hearthside }) => {
  const { page } = hearthside
  let hash = ''
  // One in thirty starts with digits only, which could be a date.
  for (let at = 0; !/^(?=.{0,6}\d)(?=.{0,6}[a-f])/.test(hash); at++)
    hash = commit(hearthside, 'Keep empty rows in the import', { 'src/import.ts': `export const rows = ${at}\n` })
  const short = hash.slice(0, 7)
  await hearthside.send(`Fixed in ${short} and \`${short}\`, not in 1a2b3c4 or \`git show ${short}\``)
  const links = hearthside.transcript().getByRole('button', { name: short, exact: true })
  await expect(links).toHaveCount(2)
  await expect(links.first()).toHaveAttribute('title', /^Keep empty rows in the import, /)
  await expect(hearthside.transcript().getByRole('button', { name: '1a2b3c4' })).toHaveCount(0)
  await links.first().press('Enter')
  const shown = changes(hearthside).getByRole('article', { name: 'Commit' })
  await expect(shown.getByRole('heading', { name: 'Keep empty rows in the import' })).toBeVisible()
  // In the place of the list, from which another one can be opened.
  await links.last().click()
  await expect(shown).toBeVisible()
  await expect(page.getByRole('alert')).toBeHidden()
})

test('go from a commit to the chat that wrote it', async ({ hearthside }) => {
  const line = 'export const toCents = (euros: number) => Math.round(euros * 100)'
  await hearthside.compare('Fix the prices')
  for (const name of [OPUS, SOL]) await expect(hearthside.side(name)).toContainText('Echo: Fix the prices')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const changes = [{ path: '/gone/shop-prices/src/price.ts', kind: 'update', diff: `@@ -1,1 +1,1 @@\n-old\n+${line}` }]
  const json = JSON.stringify({ id: 'edit', status: 'completed', content: { _tag: 'FileChange', changes } })
  db.prepare(
    "INSERT INTO items (threadId, id, json, at) SELECT id, 'edit', ?, ? FROM threads ORDER BY rowid LIMIT 1",
  ).run(json, Date.now())
  db.close()
  commit(hearthside, 'Something else', { 'other.ts': 'export const somethingElse = "nobody knows who"\n' })
  commit(hearthside, 'Round prices', { 'src/price.ts': `${line}\n` })
  await hearthside.launch()
  const { page } = hearthside
  await hearthside.newThread()
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await panel.getByRole('button', { name: 'History' }).click()
  const shown = panel.getByRole('article', { name: 'Commit' })
  await panel.getByText('Something else').click()
  await expect(shown.getByRole('heading', { name: 'Something else' })).toBeVisible()
  await expect(shown.getByRole('button', { name: 'Fix the prices' })).toHaveCount(0)
  await panel.getByRole('button', { name: 'History', exact: true }).last().click()
  await panel.getByText('Round prices').click()
  await shown.getByRole('button', { name: 'Fix the prices' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Fix the prices' })).toBeVisible()
  // By itself, though it was last seen beside the other one, and at what it changed.
  await expect(hearthside.transcript().getByText(`+${line}`)).toBeInViewport()
})

test('load older commits when they are scrolled to', async ({ hearthside }) => {
  addCommits(hearthside.project, 230)
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  await expect(panel.getByText('230', { exact: true })).toBeVisible()
  await expect(panel.getByRole('listitem')).toHaveCount(101)
  await expect(async () => {
    await panel.getByRole('listitem').last().scrollIntoViewIfNeeded()
    await expect(panel.getByRole('listitem')).toHaveCount(231, { timeout: 500 })
  }).toPass()
  await expect(panel.getByRole('listitem').last()).toContainText('First')

  // Reading an old one goes on when the agent commits.
  const old = panel.getByText('60', { exact: true })
  await old.scrollIntoViewIfNeeded()
  commit(hearthside, 'Something new')
  await expect(panel.getByText('Something new')).toBeAttached()
  await expect(panel.getByRole('listitem').nth(231)).toContainText('First')
  await expect(old).toBeInViewport()
})

test('see who changed a line, and what else happened to the file', async ({ hearthside }) => {
  const { page } = hearthside
  commit(hearthside, 'Add prices', {
    'prices.ts': 'export const milk = 1\nexport const bread = 2\nexport const eggs = 3\n',
  })
  hearthside.git('mv', 'prices.ts', 'shop.ts')
  const second = commit(hearthside, 'Bread is dearer', {
    'shop.ts': 'export const milk = 1\nexport const bread = 3\nexport const eggs = 3\n',
  })
  commit(hearthside, 'Something else')
  await hearthside.panel('Files')
  const panel = files(hearthside)
  await panel.getByRole('treeitem', { name: 'shop.ts' }).click()
  const toggle = panel.getByRole('button', { name: 'Blame' })
  await expect(panel.locator('.cm-blame')).toBeHidden()
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  const blamed = panel.locator('.cm-blame [data-commit]')
  await expect(blamed).toHaveCount(3)
  await expect(blamed.nth(1)).toContainText(second.slice(0, 7))

  // It goes along with lines that are not saved yet, and then says whose those are.
  await panel.locator('.cm-content').click()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('// Prices\n')
  await expect(blamed).toHaveCount(3)
  await page.keyboard.press('Meta+s')
  await expect(panel.getByText('Not committed', { exact: true })).toHaveCount(1)
  await expect(blamed).toHaveCount(3)

  await blamed.nth(1).click()
  const shown = changes(hearthside).getByRole('article', { name: 'Commit' })
  await expect(shown.getByRole('heading', { name: 'Bread is dearer' })).toBeVisible()
  await expect(changes(hearthside).getByLabel('Diff of shop.ts')).toContainText('bread = 3')

  await hearthside.panel('Files')
  await expect(blamed).toHaveCount(3)
  await panel.getByRole('button', { name: 'History of this file' }).click()
  const commits = changes(hearthside).getByRole('list', { name: 'Commits' }).getByRole('listitem')
  await expect(commits).toHaveCount(2)
  await commits.nth(1).getByRole('button').click()
  await expect(shown.getByRole('heading', { name: 'Add prices' })).toBeVisible()
  await expect(changes(hearthside).getByLabel('Diff of prices.ts')).toContainText('bread = 2')
  await changes(hearthside).getByRole('button', { name: 'History of shop.ts' }).click()
  await changes(hearthside).getByRole('button', { name: 'Show all commits' }).click()
  await expect(commits).toHaveCount(4)
})

test('blame goes on by itself after git failed', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*blame*')
  commit(hearthside, 'Add prices', { 'shop.ts': 'export const milk = 1\n' })
  await hearthside.panel('Files')
  const panel = files(hearthside)
  await panel.getByRole('treeitem', { name: 'shop.ts' }).click()
  writeFileSync(broken, '')
  await panel.getByRole('button', { name: 'Blame' }).click()
  const problem = hearthside.page.getByText('broken')
  await expect(problem).toBeVisible()
  rmSync(broken)
  await expect(panel.locator('.cm-blame [data-commit]')).toHaveCount(1, { timeout: 20_000 })
  await expect(problem).toBeHidden()
})

test('the history goes on by itself after git failed', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*--skip=*')
  addCommits(hearthside.project, 230)
  writeFileSync(broken, '')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  const problem = panel.getByText('broken')
  const commits = panel.getByRole('list', { name: 'Commits' }).getByRole('listitem')
  await expect(problem).toBeVisible()
  rmSync(broken)
  await expect(commits).toHaveCount(101, { timeout: 20_000 })
  await expect(problem).toBeHidden()

  // The next page: what is there stays, and so does the place in it.
  writeFileSync(broken, '')
  const old = panel.getByText('140', { exact: true })
  await old.scrollIntoViewIfNeeded()
  await expect(problem).toBeAttached()
  await expect(commits).toHaveCount(100)
  rmSync(broken)
  await expect(async () => {
    await expect(old).toBeInViewport()
    expect(await commits.count()).toBeGreaterThan(101)
  }).toPass({ timeout: 20_000 })
})

test('the history stays as long as it was when git fails again on the way', async ({ hearthside }) => {
  const broken = await withBreakableGit(hearthside, '*--skip=[12]00*')
  addCommits(hearthside.project, 230)
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  await panel.getByRole('button', { name: 'History' }).click()
  const commits = panel.getByRole('list', { name: 'Commits' }).getByRole('listitem')
  await expect(commits).toHaveCount(101)
  await panel.getByText('140', { exact: true }).scrollIntoViewIfNeeded()
  await expect(commits).toHaveCount(201)
  writeFileSync(broken, '')
  const old = panel.getByText('40', { exact: true })
  await old.scrollIntoViewIfNeeded()
  const problem = panel.getByText('broken')
  await expect(problem).toBeAttached()
  // The first page comes again, but not the second.
  const seconds = () => readFileSync(`${broken}.log`, 'utf8').split('--skip=100').length - 1
  await expect.poll(seconds, { timeout: 20_000 }).toBe(2)
  await expect(problem).toBeAttached()
  await expect(commits).toHaveCount(200)
  await expect(old).toBeInViewport()
  rmSync(broken)
  await expect(problem).toBeHidden({ timeout: 20_000 })
  await expect(panel.getByText('First', { exact: true })).toBeAttached({ timeout: 20_000 })
})

test('put changes away and take them back', async ({ hearthside }) => {
  hearthside.write('README.md', '# Shop\n\nHalf an idea\n')
  hearthside.write('idea.ts', 'export {}\n')
  await hearthside.panel('Changes')
  const panel = changes(hearthside)
  const stashes = panel.getByRole('region', { name: 'Stashes' })
  await expect(panel.getByRole('listitem')).toHaveCount(2)
  await expect(stashes).toBeHidden()
  await panel.getByLabel('Commit message').fill('Half an idea')
  await panel.getByRole('button', { name: 'Stash', exact: true }).click()
  await expect(panel.getByText('No changes')).toBeVisible()
  await expect(panel.getByLabel('Commit message')).toHaveValue('')
  expect(existsSync(join(hearthside.project, 'idea.ts'))).toBe(false)

  await stashes.getByRole('button', { name: 'Stashes' }).click()
  await stashes.getByRole('button', { name: /^Half an idea/ }).click()
  const shown = panel.getByRole('article', { name: 'Stash' })
  await expect(shown.getByRole('heading', { name: 'Half an idea' })).toBeVisible()
  await shown.getByRole('button', { name: 'idea.ts' }).click()
  await expect(panel.getByLabel('Diff of idea.ts')).toContainText('export {}')
  await shown.getByRole('button', { name: 'Apply Half an idea' }).click()
  await expect(panel.getByTitle('Untracked: idea.ts')).toBeVisible()
  await expect(stashes).toContainText('Half an idea')

  // Dropping can't be undone, so it asks.
  await hearthside.answer(1)
  await stashes.getByRole('button', { name: 'Drop Half an idea' }).click()
  await expect(stashes).toContainText('Half an idea')
  await hearthside.answer(0)
  await stashes.getByRole('button', { name: 'Drop Half an idea' }).click()
  await expect(stashes).toBeHidden()
  expect(readFileSync(join(hearthside.project, 'README.md'), 'utf8')).toContain('Half an idea')

  await panel.getByRole('button', { name: 'Stash', exact: true }).click()
  await stashes.getByRole('button', { name: 'Pop Unnamed, from main' }).click()
  await expect(stashes).toBeHidden()
  await expect(panel.getByTitle('Untracked: idea.ts')).toBeVisible()
})

test('review a pull request from a fork in a chat and a folder of its own', async ({ hearthside }) => {
  withRemote(hearthside)
  hearthside.git('checkout', '-qb', 'theirs')
  const head = commit(hearthside, 'Show prices with VAT', { 'vat.ts': 'export const vat = 0.21\n' })
  hearthside.git('push', '-q', 'origin', 'HEAD:refs/pull/20/head')
  hearthside.git('checkout', '-q', 'main')
  hearthside.git('branch', '-qD', 'theirs')
  const gitHub = new FakeGh(join(hearthside.home, 'bin'))
  const [title, author] = ['Show prices with VAT', { login: 'cat' }]
  const summary = { number: 20, title, isDraft: false, author, commits: { nodes: [] } }
  gitHub.set({
    inbox: { toReview: [summary], mine: [], assigned: [] },
    pullRequests: [
      rawPullRequest({
        ...{ number: 20, title, author, headRefName: 'vat' },
        headRepository: { nameWithOwner: 'cat/shop' },
      }),
    ],
  })
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+p')
  const inbox = page.getByRole('dialog', { name: 'Pull requests' })
  await expect(inbox.getByRole('option')).toHaveCount(1)
  await inbox.getByRole('combobox').press('Meta+Enter')

  await expect(page.getByRole('heading', { level: 1, name: '#20 Show prices with VAT' })).toBeVisible()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #20 by @cat/)
  const panel = page.getByRole('complementary', { name: 'Pull request' })
  await expect(panel.getByRole('heading', { name: 'Show prices with VAT #20' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Works in/ })).toContainText('pr-20-vat')
  const folder = join(dirname(hearthside.project), 'shop-pr-20-vat')
  await expect.poll(() => existsSync(join(folder, 'vat.ts'))).toBe(true)
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim()).toBe(head)
  // Sending is up to the user.
  await expect(hearthside.transcript()).not.toContainText('Review pull request')
  await expect(message(hearthside)).toHaveValue(/git diff origin\/main\.\.\.HEAD/)

  // From the panel, in the same folder.
  await panel.getByRole('button', { name: 'Review in a new chat' }).click()
  const chats = hearthside.sidebar().getByText('#20 Show prices with VAT')
  await expect(chats).toHaveCount(2)
  await expect(page.getByRole('button', { name: /^Works in/ })).toContainText('pr-20-vat')

  // And with the mouse from the list.
  const opened = hearthside.sidebar().locator('[aria-current=true]')
  const before = await opened.elementHandle()
  await page.keyboard.press('Meta+Shift+p')
  await expect(inbox.getByRole('option')).toHaveCount(1)
  // Asking twice is still wanting that chat.
  await hearthside.beforeAnswers(() => inbox.getByRole('button', { name: 'Review in a new chat' }).dblclick())
  await expect(chats).toHaveCount(3)
  await expect.poll(() => before?.getAttribute('aria-current')).not.toBe('true')
  const second = await opened.elementHandle()
  await expect(panel.getByRole('button', { name: 'Review in a new chat' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+p')
  await expect(inbox.getByRole('option')).toHaveCount(1)
  await hearthside.beforeAnswers(async () => {
    await inbox.getByRole('button', { name: 'Review in a new chat' }).click()
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: 'Review in a new chat' }).click()
  })
  await expect(chats).toHaveCount(4)
  await expect.poll(() => second?.getAttribute('aria-current')).not.toBe('true')

  // Whoever does something meanwhile stays there. The new chat says that it has a message.
  const unsent = hearthside.sidebar().getByText('Unsent message')
  await expect(unsent).toHaveCount(3)
  await page.keyboard.press('Meta+Shift+p')
  await expect(inbox.getByRole('option')).toHaveCount(1)
  await hearthside.beforeAnswers(async () => {
    await inbox.getByRole('button', { name: 'Review in a new chat' }).click()
    await page.keyboard.press('Escape')
    await message(hearthside).fill('Half a ')
    await page.keyboard.press('End')
  })
  await expect(chats).toHaveCount(5)
  await expect(unsent).toHaveCount(4)
  await page.keyboard.type('thought')
  await expect(message(hearthside)).toHaveValue('Half a thought')
  await chats.first().click()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #20 by @cat/)
  await expect(panel.getByRole('heading', { name: 'Show prices with VAT #20' })).toBeVisible()

  // Another one meanwhile is a chat too, and the one that opens.
  hearthside.git('push', '-q', 'origin', 'HEAD:refs/pull/21/head')
  const other = { ...summary, number: 21, title: 'Round the prices' }
  const [headRefName, headRepository] = ['round', { nameWithOwner: 'cat/shop' }]
  gitHub.set({
    inbox: { toReview: [summary, other], mine: [], assigned: [] },
    pullRequests: [
      rawPullRequest({ number: 20, title, author, headRefName: 'vat', headRepository }),
      rawPullRequest({ number: 21, title: other.title, author, headRefName, headRepository }),
    ],
  })
  const review = (row: string) => inbox.getByRole('option', { name: row }).getByRole('button')
  await page.keyboard.press('Meta+Shift+p')
  await expect(inbox.getByRole('option')).toHaveCount(2)
  await hearthside.beforeAnswers(async () => {
    await review(title).click()
    await page.keyboard.press('Meta+Shift+p')
    await review(other.title).click()
  })
  await expect(page.getByRole('heading', { level: 1, name: '#21 Round the prices' })).toBeVisible()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #21 by @cat/)
  await expect(chats).toHaveCount(6)
  await chats.first().click()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #20 by @cat/)
})

test('the list says that it asks GitHub for a review, until the chat opens or that fails', async ({ hearthside }) => {
  withRemote(hearthside)
  hearthside.git('push', '-q', 'origin', 'HEAD:refs/pull/20/head')
  const summary = { number: 20, title: 'VAT', isDraft: false, author: { login: 'cat' }, commits: { nodes: [] } }
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    inbox: { toReview: [summary], mine: [], assigned: [] },
    pullRequests: [rawPullRequest({ number: 20, title: 'VAT', headRefName: 'vat' })],
  })
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  const inbox = page.getByRole('dialog', { name: 'Pull requests' })
  const chats = hearthside.sidebar().getByText('#20 VAT')
  await expect(message(hearthside)).toBeFocused()
  /** Asks for a review, of a GitHub that takes until the file it gives is there. */
  const ask = async (name: string, fail: { code: number; stderr: string } | null = null) => {
    const go = join(hearthside.home, name)
    gitHub.set({ fail: null })
    await page.keyboard.press('Meta+Shift+p')
    await expect(inbox.getByRole('option')).toHaveCount(1)
    // It asks for the list again each time.
    await expect.poll(() => gitHub.calls().filter(({ input }) => input.includes('toReview')).length).toBe(++lists)
    // Both before it starts, as it reads them only once.
    gitHub.set({ waitsFor: go, fail })
    await page.keyboard.press('Meta+Enter')
    await expect(inbox.getByRole('option')).toContainText('Asking GitHub…')
    return go
  }
  let lists = 0
  const unreachable = { code: 1, stderr: 'error connecting to api.github.com' }

  const failing = await ask('one', unreachable)
  writeFileSync(failing, '')
  await expect(inbox).toBeHidden()
  await expect(page.getByRole('alert')).toContainText('GitHub can’t be reached.')
  await page.keyboard.type('Still here')
  await expect(message(hearthside)).toHaveValue('Still here')

  const left = await ask('two')
  await page.keyboard.press('Escape')
  await expect(inbox).toBeHidden()
  writeFileSync(left, '')
  await expect(chats).toHaveCount(1)
  await expect(message(hearthside)).toHaveValue('Still here')

  // Who goes on in the list keeps it, and it says what came of the review.
  const search = inbox.getByRole('combobox')
  const typed = await ask('typed', unreachable)
  await search.pressSequentially('VA')
  writeFileSync(typed, '')
  await expect(inbox.getByRole('option')).toContainText('Failed')
  await search.pressSequentially('T')
  await expect(search).toHaveValue('VAT')
  await page.keyboard.press('Escape')
  await expect(message(hearthside)).toHaveValue('Still here')

  const moved = await ask('moved')
  await page.keyboard.press('ArrowDown')
  writeFileSync(moved, '')
  await expect(inbox.getByRole('option')).toContainText('Chat made')
  await expect(chats).toHaveCount(2)
  await page.keyboard.press('Meta+Enter')
  await expect(inbox).toBeHidden()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #20/)
  await expect(chats).toHaveCount(2)

  writeFileSync(await ask('three'), '')
  await expect(page.getByRole('heading', { level: 1, name: '#20 VAT' })).toBeVisible()
  await expect(inbox).toBeHidden()
  await expect(message(hearthside)).toBeFocused()
  await expect(message(hearthside)).toHaveValue(/^Review pull request #20/)
})

test('a review goes on with what the author pushed since', async ({ hearthside }) => {
  withRemote(hearthside)
  hearthside.git('checkout', '-qb', 'vat')
  const push = (rate: string) => {
    const headRefOid = commit(hearthside, `VAT of ${rate}`, { 'vat.ts': `export const vat = ${rate}\n` })
    hearthside.git('push', '-qf', 'origin', 'HEAD:vat', 'HEAD:refs/pull/20/head')
    // Merging it is not up to who reviews it.
    gitHub.set({
      permission: 'READ',
      pullRequests: [rawPullRequest({ number: 20, title: 'VAT', headRefName: 'vat', headRefOid, isDraft: true })],
    })
    return headRefOid
  }
  const summary = { number: 20, title: 'VAT', isDraft: true, author: { login: 'cat' }, commits: { nodes: [] } }
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    inbox: { toReview: [summary], mine: [], assigned: [] },
  })
  push('0.21')
  hearthside.git('checkout', '-q', '--detach')
  hearthside.git('branch', '-qD', 'vat')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+p')
  const inbox = page.getByRole('dialog', { name: 'Pull requests' })
  await expect(inbox.getByRole('option')).toHaveCount(1)
  await inbox.getByRole('combobox').press('Meta+Enter')
  const panel = page.getByRole('complementary', { name: 'Pull request' })
  await expect(page.getByRole('button', { name: /^Works in/ })).toContainText('vat')
  await expect(panel.getByRole('heading', { name: 'VAT #20' })).toBeVisible()
  const folder = join(dirname(hearthside.project), 'shop-vat')
  await expect.poll(() => existsSync(join(folder, 'vat.ts'))).toBe(true)
  const isBehind = panel.getByText('The latest commit isn’t in this folder.')
  await expect(isBehind).toBeHidden()

  // The author mends it with an amended commit.
  hearthside.git('reset', '-q', '--hard', 'HEAD~1')
  const head = push('0.09')
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(isBehind).toBeVisible()
  writeFileSync(join(folder, 'vat.ts'), 'mine\n')
  await panel.getByRole('button', { name: 'Pull', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('This folder has work of its own')
  expect(readFileSync(join(folder, 'vat.ts'), 'utf8')).toBe('mine\n')
  execFileSync('git', ['checkout', '-q', '--', '.'], { cwd: folder })
  await panel.getByRole('button', { name: 'Pull', exact: true }).click()
  await expect(isBehind).toBeHidden()
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: folder, encoding: 'utf8' }).trim()).toBe(head)
  await expect(page.getByRole('alert')).toBeHidden()
})

test('blame that is turned off in one tab is off in the others', async ({ hearthside }) => {
  commit(hearthside, 'Add files', { 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 2\n' })
  await hearthside.panel('Files')
  const panel = files(hearthside)
  const toggle = panel.getByRole('button', { name: 'Blame' })
  const blamed = panel.locator('.cm-blame')
  await panel.getByRole('treeitem', { name: 'a.ts' }).click()
  await toggle.click()
  await expect(blamed).toBeVisible()
  await hearthside.page.getByRole('button', { name: 'Fill the window' }).click()
  await panel.getByRole('treeitem', { name: 'b.ts' }).click()
  await expect(panel.locator('.cm-content')).toContainText('b = 2')
  await expect(blamed).toBeVisible()
  await toggle.click()
  await expect(blamed).toHaveCount(0)
  await panel.getByRole('tab', { name: 'a.ts' }).click()
  await expect(panel.locator('.cm-content')).toContainText('a = 1')
  await expect(blamed).toHaveCount(0)
  await toggle.click()
  await expect(blamed).toBeVisible()
})

test('show the chat although the panel that was open no longer exists', async ({ hearthside }) => {
  const { page } = hearthside
  await page.evaluate(() => {
    localStorage.setItem('panel', '"preview"')
    localStorage.setItem('panel-wide', 'true')
  })
  await page.reload()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
})
