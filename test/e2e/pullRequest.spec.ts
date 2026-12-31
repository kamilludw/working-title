import { execFileSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { checkRun, checksOf, FakeGh, type GitHubState, PASSED, rawPullRequest, reviewThread } from '../fakeGh.ts'
import { test as base, expect, type Hearthside } from './harness.ts'

/** The app again, with a GitHub that has the project, and the branch `basket` checked out. */
const test = base.extend<{ gitHub: FakeGh }>({
  gitHub: async ({ hearthside }, use) => {
    const { home } = hearthside
    const gitHub = new FakeGh(join(home, 'bin'))
    execFileSync('git', ['init', '-q', '--bare', join(home, 'acme', 'shop.git')])
    hearthside.git('remote', 'add', 'origin', join(home, 'acme', 'shop.git'))
    hearthside.git('push', '-q', 'origin', 'main')
    hearthside.git('checkout', '-qb', 'basket')
    hearthside.write('basket.ts', 'export {}\n')
    hearthside.git('add', '.')
    hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'Add a basket')
    await hearthside.app.close()
    await hearthside.launch({ PATH: gitHub.path })
    // Until then, shortcuts do nothing.
    await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
    await use(gitHub)
  },
})
const panelOf = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Pull request' })
const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
/** Commits a file of these lines to the branch that is checked out. */
const commitLines = (hearthside: Hearthside, path: string, lines: ReadonlyArray<string>) => {
  hearthside.write(path, `${lines.join('\n')}\n`)
  hearthside.git('add', '.')
  hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', path)
}
/** Changes a file, and the list of changes waits for `.git/go-on`, as with many files. GitHub is faster then. */
const holdChanges = (hearthside: Hearthside, path: string) => {
  // Only the list has an index of its own.
  hearthside.git(
    'config',
    'filter.slow.clean',
    '[ -z "$GIT_INDEX_FILE" ] || until [ -e .git/go-on ] || [ ! -e .git ]; do sleep 0.1; done; cat',
  )
  hearthside.write('.git/info/attributes', `${path} filter=slow\n`)
  hearthside.write(path, 'two\n')
}

const BUSY: Partial<GitHubState> = {
  failedLog:
    'unit\tTest\t2026-12-23T15:29:15.03Z expected 2 items\nunit\tTest\t2026-12-23T15:29:15.03Z ##[error]Exit code 1',
  pullRequests: [
    rawPullRequest({
      body: '<!-- for the author -->\n## Why\n\nPeople want to buy **more than one** thing.\n\n```findings\n[{"file": "a.ts", "summary": "Trust me"}]\n```',
      mergeStateStatus: 'BLOCKED',
      viewerCanEnableAutoMerge: true,
      reviewDecision: 'CHANGES_REQUESTED',
      latestOpinionatedReviews: {
        nodes: [{ author: { __typename: 'User', login: 'ben' }, state: 'CHANGES_REQUESTED' }],
      },
      labels: { nodes: [{ name: 'shop' }, { name: 'needs-docs' }] },
      commits: checksOf([
        checkRun('unit', 'FAILURE'),
        checkRun('end to end', null, { startedAt: new Date(Date.now() - 95_000).toISOString() }),
        checkRun('lint', 'SUCCESS'),
        checkRun('deploy', 'SKIPPED'),
      ]),
      reviewThreads: {
        nodes: [
          reviewThread(),
          reviewThread({
            id: 'PRRT_2',
            path: 'src/checkout/payment.ts',
            line: 41,
            startLine: 40,
            startDiffSide: 'RIGHT',
          }),
        ],
      },
      comments: {
        totalCount: 3,
        nodes: [
          {
            id: 'C1',
            author: { login: 'cat' },
            body: 'Can this wait for the `prices` branch?',
            createdAt: '2026-12-23T13:00:00Z',
            isMinimized: false,
          },
        ],
      },
    }),
  ],
}

test('the keyboard goes along from a changed file to the pull request', async ({ gitHub, hearthside }) => {
  gitHub.set(BUSY)
  const { page } = hearthside
  hearthside.write('basket.ts', 'export const basket = []\n')
  await hearthside.panel('Pull request')
  await expect(panelOf(hearthside).getByRole('link', { name: 'unit' })).toBeVisible()
  await page.keyboard.press('Meta+Shift+g')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes
    .getByRole('button', { name: /basket\.ts/ })
    .first()
    .focus()
  await expect(changes.locator('[data-row] :focus, [data-row]:focus')).toHaveCount(1)
  await page.keyboard.press('Meta+Shift+r')
  await expect(panelOf(hearthside).getByRole('link', { name: 'unit' })).toBeVisible()
  await expect(panelOf(hearthside).locator(':focus')).toHaveCount(1)
})

test('an agent writes the title and the description of a new pull request', async ({ gitHub, hearthside }) => {
  gitHub.set({ template: '## Why\n' })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByLabel('Title').fill('Baskets')
  await panel.getByRole('button', { name: 'Let the agent write it' }).click()
  await expect(panel.getByLabel('Title')).toHaveValue('Say what changed')
  await expect(panel.getByLabel('Description')).toHaveValue(/^Written by /)
  await expect(panel.getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await panel.getByRole('button', { name: 'Back to my text' }).click()
  await expect(panel.getByLabel('Title')).toHaveValue('Baskets')
  await expect(panel.getByLabel('Description')).toHaveValue('## Why\n')
})

test('a new pull request ends with what the examples of the chat give, once each time it is written', async ({
  gitHub: _,
  hearthside,
}) => {
  const { app, page } = hearthside
  const git = (...args: ReadonlyArray<string>) => hearthside.git('-c', 'user.name=t', '-c', 'user.email=t@e', ...args)
  const examples = [
    { label: '3 pens at €0.35 | 19% tax', command: 'if [ -e price.sh ]; then bash price.sh; else echo €1.26; fi' },
    { label: 'The shop', command: 'echo open' },
  ]
  const write = { 'price.sh': 'echo €1.25\n' }
  await hearthside.send(`example ${JSON.stringify({ examples, write, says: 'Rounded per order.' })}`)
  const card = page.getByRole('region', { name: 'Run 2 examples, before and now?' })
  await card.getByRole('button', { name: /^(Yes|Allow once)$/ }).click()
  await expect(hearthside.transcript().getByRole('region', { name: 'Before and now', exact: true })).toBeVisible()
  git('add', '.')
  git('commit', '-qm', 'Round per order')

  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const body = panel.getByLabel('Description')
  const table =
    '**Before and now**\n\n| Example | Before | Now |\n| --- | --- | --- |\n| `3 pens at €0.35 \\| 19% tax` | `€1.26` | `€1.25` |\n\nSame on 1 more.'
  for (const _ of ['first', 'again']) {
    await panel.getByRole('button', { name: 'Let the agent write it' }).click()
    await expect(body).toHaveValue(/^Written by /)
    const text = await body.inputValue()
    expect([text.split(table).length, text.endsWith(`\n\n${table}`)]).toEqual([2, true])
    await body.fill(`Mine. ${text}`)
  }
  const shot = async (name: string) => {
    if (!process.env.HEARTHSIDE_SHOTS) return
    for (const width of [1440, 1100, 640]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 900), width)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${process.env.HEARTHSIDE_SHOTS}/${name}-${width}-${colorScheme}.png` })
      }
    }
  }
  await shot('pull-request-form')
  await body.press('Meta+Enter')
  await expect(panel.getByRole('row')).toHaveText(['ExampleBeforeNow', '3 pens at €0.35 | 19% tax€1.26€1.25'])
  await shot('pull-request-table')
})

test('a check that takes far too long says how long it usually takes', async ({ gitHub, hearthside }) => {
  const startedAt = new Date(Date.now() - 21 * 60_000).toISOString()
  const commits = checksOf([checkRun('e2e', null, { startedAt }), checkRun('unit', null, { startedAt })])
  const merged = checksOf([checkRun('e2e', 'SUCCESS', { completedAt: '2026-12-23T15:09:30Z' })])
  gitHub.set({ pullRequests: [rawPullRequest({ commits })], merged: [merged, merged, merged] })
  await hearthside.panel('Pull request')
  const checks = panelOf(hearthside).getByRole('listitem')
  await expect(checks.filter({ hasText: 'CI / e2e' })).toHaveText(/for 21m \d+s, usually 9m$/)
  await expect(checks.filter({ hasText: 'CI / unit' })).toHaveText(/for 21m \d+s$/)
})

test('a new pull request says which tests it deletes or skips, and opens them there', async ({
  gitHub: _,
  hearthside,
}) => {
  const git = (...args: ReadonlyArray<string>) => hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', ...args)
  hearthside.git('checkout', '-q', 'main')
  for (const name of ['a', 'b', 'c', 'd']) commitLines(hearthside, `${name}.test.ts`, [`it('${name}', () => {})`])
  commitLines(hearthside, 'export.test.ts', ["it('writes', () => {})", "it('reads', () => {})"])
  hearthside.git('push', '-q', 'origin', 'main')
  git('rebase', '-q', 'main', 'basket')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByLabel('Title')).toHaveValue('Add a basket')
  await expect(panel.getByText(/Deletes|Skips/)).toHaveCount(0)

  git('rm', '-q', 'a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts')
  commitLines(hearthside, 'export.test.ts', ["it('writes', () => {})", "it.skip('reads', () => {})"])
  await hearthside.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const line = panel.getByText(/^Deletes/)
  await expect(line).toHaveText('Deletes a.test.ts, b.test.ts, c.test.ts and 1 more. Skips a test: export.test.ts:2')
  await expect(line).toHaveAttribute('title', /^a\.test\.ts\n.*\n.*\nd\.test\.ts\nexport\.test\.ts:2$/)
  await expect(panel.getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await panel.getByLabel('Into').fill('other')
  await expect(line).toHaveCount(0)
  await panel.getByLabel('Into').fill('main')
  await line.getByRole('button', { name: 'export.test.ts:2' }).click()
  await expect(hearthside.page.locator('.cm-activeLine')).toHaveText("it.skip('reads', () => {})")
})

test('the address of a pull request in ⌘K opens its chat, or a review', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  const url = 'https://github.com/acme/shop/pull/12'
  const search = page.getByRole('combobox', { name: 'Commands and chats' })
  const options = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('option')
  const status = page.getByRole('dialog', { name: 'Commands and chats' }).getByRole('status')
  hearthside.git('worktree', 'add', '-q', '-b', 'retry', '../retry')
  await page.keyboard.press('Meta+k')
  await search.fill('retry')
  await expect(options).toHaveText(['retryshop'])
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: /^Works in/ })).toHaveText('retry')
  await hearthside.send('Fix login')
  await expect(hearthside.transcript()).toContainText('Echo: Fix login')
  await hearthside.newThread()

  gitHub.set({ pullRequests: [rawPullRequest({ headRefName: 'retry' })] })
  await page.keyboard.press('Meta+k')
  await search.fill(`${url}/files`)
  await expect(options).toHaveText(['Fix login#12 · shop · works on it', 'Review #12 in a new chatshop'])
  await search.fill('Fix login')
  await expect(options.first()).toHaveText('Fix loginshop')
  await search.fill('https://github.com/acme/till/pull/12')
  await expect(status).toHaveText('No project here is acme/till.')
  await expect(options).toHaveCount(0)
  await search.fill(url.replace('12', '99'))
  await expect(status).toHaveText('There is no pull request #99.')

  // Enter at once waits for GitHub.
  await search.fill(url)
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: Fix login')

  gitHub.set({
    pullRequests: [rawPullRequest({ headRefName: 'retry', headRepository: { nameWithOwner: 'eve/shop' } })],
  })
  await page.keyboard.press('Meta+k')
  await search.fill(url)
  await expect(options).toHaveText(['Review #12 in a new chatshop'])
  await page.keyboard.press('Escape')

  // One without a chat.
  hearthside.git('push', '-q', 'origin', 'main:refs/heads/tidy')
  gitHub.set({ pullRequests: [rawPullRequest({ headRefName: 'tidy' })] })
  await page.keyboard.press('Meta+k')
  await search.fill(url)
  await expect(options).toHaveText(['Review #12 in a new chatshop'])
  await page.keyboard.press('Enter')
  await expect(message(hearthside)).toHaveValue(/^Review pull request #12/)
})

test('create a pull request from the branch, as a draft', async ({ gitHub, hearthside }) => {
  gitHub.set({ template: '## Why\n' })
  await hearthside.panel('Pull request')
  let panel = panelOf(hearthside)
  await expect(panel.getByLabel('Title')).toHaveValue('Add a basket')
  await expect(panel.getByLabel('Into')).toHaveValue('main')
  await panel.getByLabel('Description').fill('## Why\nTo buy things.')
  // What was typed is still there later.
  await hearthside.panel('Pull request')
  await hearthside.panel('Pull request')
  await expect(panel.getByLabel('Description')).toHaveValue('## Why\nTo buy things.')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  panel = panelOf(hearthside)
  await expect(panel.getByLabel('Description')).toHaveValue('## Why\nTo buy things.')
  await expect(panel.getByRole('switch', { name: 'Draft' })).toBeChecked()
  // Only with ⌘: Enter alone must not publish anything.
  await panel.getByLabel('Title').press('Enter')
  await expect(panel.getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await panel.getByLabel('Description').press('Meta+Enter')

  await expect(panel.getByRole('heading', { name: 'Add a basket #13' })).toBeVisible()
  await expect(panel.getByText('Draft', { exact: true })).toBeVisible()
  await expect(panel.getByText('To buy things.')).toBeVisible()
  expect(hearthside.git('rev-parse', 'origin/basket')).toBe(hearthside.git('rev-parse', 'HEAD'))

  await panel.getByRole('button', { name: 'Mark ready' }).click()
  await expect(panel.getByText('Open', { exact: true })).toBeVisible()
  await hearthside.answer(1)
  await panel.getByRole('button', { name: 'Merge…' }).click()
  await expect(panel.getByRole('button', { name: 'Merge…' })).toBeEnabled()
  expect(gitHub.changes().some(({ args }) => args[1] === 'merge')).toBe(false)
  await hearthside.answer(0)
  await panel.getByLabel('How to merge').selectOption('Merge commit')
  await panel.getByRole('button', { name: 'Merge…' }).click()
  await expect(panel.getByText('Merged', { exact: true })).toBeVisible()
  expect(gitHub.changes().at(-1)?.args).toContain('--merge')
  await expect(hearthside.page.getByRole('alert')).toBeHidden()
})

test('what was typed for a new pull request goes along when its branch is renamed', async ({
  gitHub: _,
  hearthside,
}) => {
  await hearthside.panel('Pull request')
  await panelOf(hearthside).getByLabel('Title').fill('Baskets')
  await hearthside.panel('Changes')
  const name = hearthside.page.getByRole('button', { name: 'Branch: ' })
  await name.click()
  const menu = hearthside.page.getByRole('dialog', { name: 'Branches' })
  await menu.getByRole('button', { name: 'Rename basket' }).click()
  await menu.getByLabel('Branch name').fill('big basket')
  await menu.getByRole('button', { name: 'Rename' }).click()
  await expect(name).toHaveText('big-basket')
  await hearthside.panel('Pull request')
  await expect(panelOf(hearthside).getByText('big-basket', { exact: true })).toBeVisible()
  await expect(panelOf(hearthside).getByLabel('Title')).toHaveValue('Baskets')
})

test('a stray Enter after a step on the pull request does nothing', async ({ gitHub: _, hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByLabel('Title').press('Meta+Enter')
  await expect(panel.getByText('Draft', { exact: true })).toBeVisible()
  const refresh = panel.getByRole('button', { name: 'Refresh' })
  await expect(refresh).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(refresh).toBeEnabled()
  await expect(message(hearthside)).toBeVisible()

  await panel.getByRole('button', { name: 'Mark ready' }).press('Enter')
  await expect(panel.getByText('Open', { exact: true })).toBeVisible()
  await expect(refresh).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(message(hearthside)).toBeVisible()
})

test('say what is only on this Mac before a merge, and push it', async ({ gitHub, hearthside }) => {
  const { app, page } = hearthside
  hearthside.git('push', '-qu', 'origin', 'basket')
  gitHub.set({
    pullRequests: [rawPullRequest(), rawPullRequest({ number: 20, title: 'Prices', headRefName: 'vat' })],
    inbox: {
      toReview: [{ number: 20, title: 'Prices', isDraft: false, author: { login: 'ben' }, commits: checksOf([]) }],
      mine: [],
      assigned: [],
    },
  })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const merge = panel.getByRole('button', { name: 'Merge…' })
  await expect(merge).toBeEnabled()
  await expect(panel).not.toContainText('Not in it')

  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Second')
  hearthside.write('left.txt', 'x\n')
  await expect(panel).toContainText('Not in it: 1 unpushed commit, 1 uncommitted file')
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (_: unknown, { detail }: { detail: string }) => {
      Object.assign(globalThis, { detail })
      return { response: 1, checkboxChecked: false }
    }) as unknown as typeof dialog.showMessageBox
  })
  await merge.click()
  await expect
    .poll(() => app.evaluate(() => (globalThis as { detail?: string }).detail))
    .toBe('Add a basket\n\nNot in it: 1 unpushed commit, 1 uncommitted file.')

  await panel.getByRole('button', { name: 'Push', exact: true }).click()
  await expect(page.getByRole('complementary', { name: 'Changes' })).toBeVisible()
  await expect.poll(() => hearthside.git('rev-parse', 'origin/basket')).toBe(hearthside.git('rev-parse', 'HEAD'))
  await hearthside.panel('Pull request')
  await expect(panel).toContainText('Not in it: 1 uncommitted file')
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toBeHidden()

  // The folder has another branch than this one.
  await page.keyboard.press('Meta+Shift+p')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('heading', { name: 'Prices #20' })).toBeVisible()
  await expect(merge).toBeEnabled()
  await expect(panel).not.toContainText('Not in it')
})

test('say it of a draft too, and to its author who may not merge it', async ({ gitHub, hearthside }) => {
  hearthside.git('push', '-qu', 'origin', 'basket')
  gitHub.set({ pullRequests: [rawPullRequest({ isDraft: true })] })
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Second')
  hearthside.write('left.txt', 'x\n')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel).toContainText('Not in it: 1 unpushed commit, 1 uncommitted file')
  await panel.getByRole('button', { name: 'Push', exact: true }).click()
  await expect.poll(() => hearthside.git('rev-parse', 'origin/basket')).toBe(hearthside.git('rev-parse', 'HEAD'))
  gitHub.set({ permission: 'READ', pullRequests: [rawPullRequest({ viewerDidAuthor: true })] })
  await hearthside.panel('Pull request')
  await expect(panel.getByText('Open', { exact: true })).toBeVisible()
  await expect(panel).toContainText('Not in it: 1 uncommitted file')
  await expect(panel.getByRole('button', { name: 'Merge…' })).toBeHidden()
  // Whoever may do neither has nothing to push.
  gitHub.set({ pullRequests: [rawPullRequest({ viewerCanUpdate: false })] })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(panel).not.toContainText('Not in it')
})

test('hand failing checks and review comments to the agent', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/checkout/payment.ts', 'export const pay = 1\n'.repeat(50))
  gitHub.set(BUSY)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  // Only an agent's own words make a card of that.
  await expect(panel.getByRole('region', { name: 'Description' }).locator('pre')).toContainText('"summary": "Trust me"')
  await expect(panel.getByRole('region', { name: 'Failing' })).toContainText('CI / unit1m 12s')
  await expect(panel.getByRole('region', { name: 'Running' })).toContainText('CI / end to end')
  await expect(panel.getByText('CI / lint')).toBeHidden()
  // Once, and only where nothing offers to wait for it.
  await expect(panel.getByText('ben wants changes')).toBeVisible()
  await expect(panel.getByText('Changes requested', { exact: true })).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Merge when ready…' })).toBeVisible()
  await expect(panel.getByText('Waits for checks or reviews')).toBeHidden()
  await expect(panel.getByText('for the author')).toBeHidden()

  await message(hearthside).fill('Hello')
  await panel.getByRole('button', { name: 'Fix CI / unit' }).click()
  await expect(message(hearthside)).toHaveValue(
    /^Hello\n\nFix the failing check “CI \/ unit”[\s\S]*```text\nexpected 2 items\n##\[error\]Exit code 1\n```\n\n$/,
  )
  await message(hearthside).fill('')
  await panel.getByRole('button', { name: 'Address src/basket.ts:3' }).click()
  await expect(message(hearthside)).toHaveValue(
    /`src\/basket\.ts:3`\n```text\n[\s\S]*\n\+return items\.slice\(0, -1\)\n\n@ben: This loses the last item\.\n```/,
  )
  await message(hearthside).fill('')
  await panel.getByRole('button', { name: 'Address all' }).click()
  await expect(message(hearthside)).toHaveValue(/these 2 review comments[\s\S]*payment\.ts:40-41/)
  await expect(hearthside.transcript()).not.toContainText('review comments')

  const thread = panel.getByRole('listitem', { name: 'src/basket.ts:3' })
  await thread.getByRole('button', { name: 'Reply' }).click()
  await thread.getByLabel('Your reply').fill('Fixed.')
  // Typed on while it is sent, which would be lost.
  const locked = await thread.getByLabel('Your reply').evaluate(async (box: HTMLTextAreaElement) => {
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
    await Promise.resolve()
    return box.readOnly
  })
  expect(locked).toBe(true)
  await expect(thread.getByText('Fixed.')).toBeVisible()
  await expect(thread.getByLabel('Your reply')).toBeHidden()
  await thread.scrollIntoViewIfNeeded()
  await thread.getByRole('button', { name: 'Resolve' }).click()
  await expect(thread).toBeHidden()

  // The other one leads to its file.
  const other = panel.getByRole('listitem', { name: 'src/checkout/payment.ts:40-41' })
  await other.getByRole('button', { name: 'payment.ts:40-41', exact: true }).click()
  await expect(
    page.getByRole('complementary', { name: 'Files' }).getByRole('tab', { name: 'payment.ts' }),
  ).toBeVisible()
  await hearthside.panel('Pull request')

  await panel.getByRole('button', { name: 'Run failed again' }).click()
  await expect(panel.getByRole('region', { name: 'Failing' })).toBeHidden()
  await hearthside.answer(0)
  await panel.getByRole('button', { name: 'Merge when ready…' }).click()
  await expect(panel.getByText('Merges by itself when ready')).toBeVisible()
  await panel.getByRole('button', { name: 'Don’t merge by itself' }).click()
  await expect(panel.getByRole('button', { name: 'Merge when ready…' })).toBeVisible()
})

test('nothing is done twice while GitHub is asked for the new state', async ({ gitHub, hearthside }) => {
  gitHub.set(BUSY)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  await expect(button('Run failed again')).toBeEnabled()
  let round = 0
  /** Does something, and `meanwhile` before GitHub answers with the new state. */
  const holding = async (act: () => Promise<void>, meanwhile: () => Promise<void>) => {
    const answers = join(hearthside.home, `answers-${++round}`)
    const before = gitHub.changes().length
    gitHub.set({ viewWaitsFor: answers })
    await act()
    await expect.poll(() => gitHub.changes().length).toBe(before + 1)
    // The change is done by now, and only its result is missing.
    await expect.poll(() => gitHub.calls().at(-1)?.args[1]).toBe('graphql')
    await meanwhile()
    writeFileSync(answers, '')
    await expect(button('Refresh')).toBeEnabled()
    expect(gitHub.changes()).toHaveLength(before + 1)
  }
  await button('Review…').click()
  await holding(
    () => button('Run failed again').click(),
    async () => {
      await expect(button('Run failed again')).toBeDisabled()
      await expect(button('Merge when ready…')).toBeDisabled()
      await expect(button('Resolve').first()).toBeDisabled()
      await expect(button('Reply').first()).toBeEnabled()
      await panel.getByLabel('Your review').fill('This loses one.')
      await expect(button('Request changes')).toBeEnabled()
    },
  )
  await expect(panel.getByRole('region', { name: 'Failing' })).toBeHidden()

  gitHub.set({ pullRequests: [rawPullRequest()] })
  await button('Refresh').click()
  await expect(button('Merge…')).toBeEnabled()
  await hearthside.answer(0)
  // GitHub refuses. Then it can be tried again, but not before what it says now is there.
  gitHub.set({ noMerge: 'Head branch was modified.' })
  const isMergeOff = () => expect(button('Merge…')).toBeDisabled()
  await holding(() => button('Merge…').click(), isMergeOff)
  await expect(hearthside.page.getByRole('alert')).toContainText('Head branch was modified.')
  await expect(button('Merge…')).toBeEnabled()
  gitHub.set({ noMerge: null })
  await holding(() => button('Merge…').click(), isMergeOff)
  await expect(panel.getByText('Merged', { exact: true })).toBeVisible()
})

test('Enter after Fix or Address sends it, once', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  gitHub.set(BUSY)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const asked = {
    'Fix CI / unit': 'Fix the failing check',
    'Address src/basket.ts:3': '@ben',
    'Address all': 'these 2',
  }
  for (const [name, text] of Object.entries(asked)) {
    await panel.getByRole('button', { name }).click()
    await expect(message(hearthside)).toBeFocused()
    expect((await message(hearthside).inputValue()).split(text)).toHaveLength(2)
    await page.keyboard.press('Enter')
    await expect(message(hearthside)).toHaveValue('')
    await expect(hearthside.transcript()).toContainText(text)
  }

  // The log takes a while. Whoever writes something else by then stays there.
  const answers = join(hearthside.home, 'answers')
  gitHub.set({ waitsFor: answers })
  await panel.getByRole('button', { name: 'Fix CI / unit' }).click()
  await hearthside.panel('Changes')
  const commit = page.getByLabel('Commit message')
  await commit.click()
  writeFileSync(answers, '')
  await expect(message(hearthside)).toHaveValue(/^Fix the failing check/)
  await page.keyboard.type('Baskets')
  await expect(commit).toHaveValue('Baskets')
})

test('what you hand over is to be pushed while the chat looks after it, said once', async ({ gitHub, hearthside }) => {
  gitHub.set({ ...BUSY, pullRequests: BUSY.pullRequests?.map((raw) => ({ ...raw, commits: checksOf([]) })) ?? [] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const address = (where: string) => panel.getByRole('button', { name: `Address ${where}` }).click()
  await address('src/basket.ts:3')
  await expect(message(hearthside)).toHaveValue(/last item\.\n```\n\n$/)
  await message(hearthside).fill('')

  const lookAfter = panel.getByRole('switch', { name: 'Look after #12' })
  await lookAfter.click()
  await expect(lookAfter).toBeChecked()
  await address('src/basket.ts:3')
  await expect(message(hearthside)).toHaveValue(/```\n\nWhen it is done and checked, commit it and push this branch/)
  await address('src/checkout/payment.ts:40-41')
  await expect(message(hearthside)).toHaveValue(
    /basket\.ts:3`[\s\S]*payment\.ts:40-41`[\s\S]*When it is done and checked/,
  )
  expect((await message(hearthside).inputValue()).split('push this branch')).toHaveLength(2)
})

test('ask a reviewer to look again', async ({ gitHub, hearthside }) => {
  gitHub.set(BUSY)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByText('ben wants changes')).toBeVisible()
  // A review that is being written mustn't get the focus, and with it what is typed next.
  await panel.getByRole('button', { name: 'Review…' }).click()
  await panel.getByRole('button', { name: 'Ask ben again' }).press('Enter')
  await expect(panel.getByText('ben asked')).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Refresh' })).toBeFocused()
  await expect(panel.getByRole('button', { name: 'Ask ben again' })).toBeHidden()
  expect(gitHub.changes()).toHaveLength(1)
})

test('say what the reviews come to when they differ, and that it waits', async ({ gitHub, hearthside }) => {
  const [first] = BUSY.pullRequests ?? []
  if (!first) throw new Error()
  gitHub.set({
    pullRequests: [
      rawPullRequest({
        ...first,
        viewerCanEnableAutoMerge: false,
        latestOpinionatedReviews: {
          nodes: [
            { author: { __typename: 'User', login: 'ben' }, state: 'CHANGES_REQUESTED' },
            { author: { __typename: 'User', login: 'cat' }, state: 'APPROVED' },
          ],
        },
      }),
    ],
  })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByText('Changes requested', { exact: true })).toBeVisible()
  await expect(panel.getByText('ben wants changes')).toBeVisible()
  await expect(panel.getByText('cat approved')).toBeVisible()
  await expect(panel.getByText('Waits for checks or reviews')).toBeVisible()
})

test('give a review, of the commit that was seen', async ({ gitHub, hearthside }) => {
  const at = (sha: string) => gitHub.set({ pullRequests: [rawPullRequest({ headRefOid: sha.repeat(40) })] })
  at('a')
  await hearthside.panel('Pull request')
  // The window is another one after the restart.
  const panel = () => panelOf(hearthside)
  const button = (name: string) => panel().getByRole('button', { name, exact: true })
  const box = () => panel().getByLabel('Your review')
  await button('Review…').click()
  await expect(button('Approve')).toBeEnabled()
  await expect(button('Request changes')).toBeDisabled()
  await expect(button('Comment')).toBeDisabled()
  await expect(box()).toBeFocused()
  await box().fill('This loses one.')

  // It fails, and the text stays, also after a restart.
  gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  await button('Request changes').click()
  await expect(hearthside.page.getByRole('alert')).toContainText('GitHub can’t be reached.')
  await expect(box()).toHaveValue('This loses one.')
  gitHub.set({ fail: null })
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await expect(box()).toHaveValue('This loses one.')

  await expect(box()).not.toBeFocused()

  // Somebody pushes, which the panel doesn't know yet.
  at('b')
  await button('Request changes').click()
  await expect(panel().getByText('Newer commits came since you began.')).toBeVisible()
  await expect(button('Request changes')).toBeDisabled()
  await expect(box()).toHaveValue('This loses one.')
  expect(gitHub.changes()).toEqual([])
  await button('I saw them').click()
  await expect(box()).toBeFocused()
  await button('Request changes').click()
  await expect(panel().getByText('me wants changes')).toHaveCount(2)
  await expect(box()).toBeHidden()
  await expect(button('Review…')).toBeVisible()
  expect(gitHub.changes()).toHaveLength(1)
})

test('comments on lines go with a review, once you say so', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  const diff = () => gitHub.set({ diff: `${hearthside.git('diff', 'main...basket')}\n` })
  gitHub.set({ pullRequests: [rawPullRequest()] })
  diff()
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('button', { name: 'Whole branch' }).click()
  await changes.getByRole('button', { name: 'basket.ts', exact: false }).first().click()
  const line = changes.locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: /^1$/ })
  await line.click()
  await changes.getByLabel('Comment', { exact: true }).fill('Nothing in it?\nReally?')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Review…' }).click()
  const list = panel.getByRole('list', { name: 'Comments on lines' })
  const request = panel.getByRole('button', { name: 'Request changes' })
  await expect(list).toBeHidden()
  await expect(request).toBeDisabled()
  await panel.getByLabel('With your comment on lines').check()
  await expect(list).toContainText('basket.ts:1Nothing in it?\nReally?')
  // Said for that review only.
  await panel.getByRole('button', { name: 'Cancel' }).click()
  await panel.getByRole('button', { name: 'Review…' }).click()
  await expect(panel.getByLabel('With your comment on lines')).not.toBeChecked()
  await panel.getByLabel('With your comment on lines').check()

  // The branch there has another file than this one.
  hearthside.write('basket.ts', 'export {}\nmore\n')
  hearthside.write('README.md', '# Market\n')
  hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qam', 'More')
  diff()
  await request.click()
  await expect(page.getByRole('alert')).toContainText('basket.ts:1 isn’t in the pull request’s diff as you saw it.')
  await expect(list).toBeVisible()
  expect(gitHub.changes()).toEqual([])

  // Seen again in the list of changes, it is about the file as it is now.
  await hearthside.panel('Changes')
  await expect(changes.locator('.cm-line').filter({ hasText: 'more' })).toBeVisible()
  await expect(changes.getByLabel('Comment', { exact: true })).toHaveValue('Nothing in it?\nReally?')
  await changes.getByRole('button', { name: 'README.md', exact: false }).first().click()
  await changes.getByRole('button', { name: 'Comment on the removed lines' }).click()
  await page.keyboard.type('Keep it.')
  await hearthside.panel('Pull request')
  // What goes along has to be chosen in sight each time.
  await expect(list).toBeHidden()
  await panel.getByLabel('With your 2 comments on lines').check()
  await request.click()
  await expect(panel.getByText('me wants changes')).toBeVisible()
  const [sent, ...others] = gitHub.changes().map(({ input }) => JSON.parse(input).variables)
  expect(others).toEqual([])
  expect(sent.threads).toEqual([
    { path: 'basket.ts', side: 'RIGHT', line: 1, body: 'Nothing in it?\nReally?' },
    { path: 'README.md', side: 'LEFT', line: 1, body: 'Keep it.' },
  ])
  await hearthside.panel('Changes')
  await expect(changes.getByLabel('Comment', { exact: true })).toHaveCount(0)
  await expect(changes.getByRole('button', { name: 'Send to chat' })).toHaveCount(0)
})

test('a comment on removed lines follows them when the branch gets newer ones of main', async ({
  gitHub,
  hearthside,
}) => {
  const { page } = hearthside
  const far = Array.from({ length: 9 }, (_, n) => `// ${n}`)
  hearthside.git('checkout', '-q', 'main')
  commitLines(hearthside, 'old.ts', [...far, 'gone', 'kept'])
  hearthside.git('push', '-q', 'origin', 'main')
  hearthside.git('checkout', '-q', 'basket')
  hearthside.git('rebase', '-q', 'main')
  commitLines(hearthside, 'old.ts', [...far, 'kept'])
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('button', { name: 'Whole branch' }).click()
  await changes.getByRole('button', { name: 'old.ts', exact: false }).first().click()
  await changes.getByRole('button', { name: 'Comment on the removed lines' }).click()
  await page.keyboard.type('Keep it.')

  // Main moves on, and the branch with it.
  hearthside.git('checkout', '-q', 'main')
  commitLines(hearthside, 'old.ts', ['// first', ...far, 'gone', 'kept'])
  hearthside.git('push', '-q', 'origin', 'main')
  hearthside.git('checkout', '-q', 'basket')
  hearthside.git('-c', 'user.name=T', '-c', 'user.email=t@e', 'merge', '-q', '--no-edit', 'main')
  gitHub.set({ diff: `${hearthside.git('diff', 'main...basket')}\n` })
  await expect(changes.getByLabel('Diff of old.ts')).toContainText('7 unchanged lines')
  await expect(changes.getByLabel('Comment', { exact: true })).toHaveValue('Keep it.')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Review…' }).click()
  await panel.getByLabel('With your comment on lines').check()
  await expect(panel.getByRole('list', { name: 'Comments on lines' })).toContainText('old.ts:11 (removed)Keep it.')
  await panel.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect.poll(() => gitHub.changes().length).toBe(1)
  expect(JSON.parse(gitHub.changes()[0]?.input ?? '').variables.threads).toEqual([
    { path: 'old.ts', side: 'LEFT', line: 11, body: 'Keep it.' },
  ])
})

test('a comment never goes along with other lines that say the same', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  commitLines(hearthside, 'new.ts', ['a() {', '  return null', '}', 'b() {', '  return null', '}'])
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('button', { name: 'Whole branch' }).click()
  await changes.getByRole('button', { name: 'new.ts', exact: false }).first().click()
  await changes.locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: /^2$/ }).last().click()
  await changes.getByLabel('Comment', { exact: true }).fill('Should throw.')
  commitLines(hearthside, 'new.ts', ['a() {', '  throw 1', '}', 'b() {', '  return null', '}'])
  gitHub.set({ diff: `${hearthside.git('diff', 'main...basket')}\n` })
  await expect(changes.locator('.cm-line').filter({ hasText: 'throw 1' })).toBeVisible()
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Review…' }).click()
  await panel.getByLabel('With your comment on lines').check()
  await panel.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('new.ts:5 isn’t in the pull request’s diff as you saw it.')
  expect(gitHub.changes()).toEqual([])
})

test('a review that is being sent stays so while the panel is closed', async ({ gitHub, hearthside }) => {
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Review…' }).click()
  await panel.getByLabel('Your review').fill('This loses one.')
  await hearthside.beforeAnswers(async () => {
    await panel.getByRole('button', { name: 'Request changes' }).click()
    await hearthside.panel('Pull request')
    await expect(panel).toBeHidden()
    await hearthside.panel('Pull request')
    await expect(panel.getByLabel('Your review')).toHaveJSProperty('readOnly', true)
    await expect(panel.getByRole('button', { name: 'Request changes' })).toBeDisabled()
  })
  await expect(panel.getByLabel('Your review')).toBeHidden()
  expect(gitHub.changes()).toHaveLength(1)
})

test('a reply goes to GitHub once, also when you look elsewhere or its answer is lost', async ({
  gitHub,
  hearthside,
}) => {
  gitHub.set({ pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread()] } })] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const box = panel.getByLabel('Your reply')
  await panel.getByRole('button', { name: 'Reply' }).click()
  await box.fill('Fixed.')
  await hearthside.beforeAnswers(async () => {
    await panel.getByRole('button', { name: 'Send' }).click()
    await hearthside.panel('Pull request')
    await expect(panel).toBeHidden()
    await hearthside.panel('Pull request')
    await expect(box).toHaveJSProperty('readOnly', true)
    await expect(panel.getByRole('button', { name: 'Send' })).toBeDisabled()
  })
  await expect(box).toBeHidden()
  expect(gitHub.changes()).toHaveLength(1)

  gitHub.set({ late: 'gh: HTTP 502' })
  await panel.getByRole('button', { name: 'Reply' }).click()
  await box.fill('Really.')
  await panel.getByRole('button', { name: 'Send' }).click()
  await expect(panel.getByText('Really.')).toBeVisible()
  await expect(box).toBeHidden()
  await expect(hearthside.page.getByRole('alert')).toBeHidden()
  expect(gitHub.changes()).toHaveLength(2)
})

test('say which comments are only on GitHub', async ({ gitHub, hearthside }) => {
  const [opening] = reviewThread().comments.nodes
  const nodes = Array.from({ length: 61 }, (_, at) => ({ ...opening, id: `C${at + 1}`, body: `Number ${at + 1}` }))
  const settled = Array(1100).fill(reviewThread({ id: 'settled', isResolved: true }))
  gitHub.set({
    pullRequests: [rawPullRequest({ reviewThreads: { nodes: [...settled, reviewThread({ comments: { nodes } })] } })],
  })
  await hearthside.panel('Pull request')
  const comments = panelOf(hearthside).getByRole('region', { name: 'Review comments' })
  await expect(comments.getByRole('listitem')).toContainText(/Number 1\s*30 more on GitHub[\s\S]*Number 32/)
  await expect(comments.getByRole('link', { name: 'More on GitHub', exact: true })).toBeVisible()
})

test('only comment on your own pull request', async ({ gitHub, hearthside }) => {
  gitHub.set({ pullRequests: [rawPullRequest({ viewerDidAuthor: true })] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Comment…' }).click()
  await panel.getByLabel('Your comment').fill('Ready for a look.')
  await expect(panel.getByRole('button', { name: 'Approve' })).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Request changes' })).toBeHidden()
  await panel.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(panel.getByRole('region', { name: 'Conversation' })).toContainText('Ready for a look.')
})

test('find a pull request and look at it from another branch', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  const summary = (number: number, title: string, state: string, login = 'ben') => ({
    number,
    title,
    isDraft: false,
    author: { login },
    commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] },
  })
  gitHub.set({
    inbox: {
      toReview: [summary(20, 'Show prices with VAT', 'FAILURE'), summary(21, 'Bump the framework', 'SUCCESS')],
      mine: [{ ...summary(12, 'Add a basket', 'PENDING', 'ana'), reviewDecision: 'APPROVED' }],
      assigned: [],
    },
    moreInInbox: { toReview: 1 },
    pullRequests: [
      rawPullRequest(),
      rawPullRequest({
        number: 20,
        title: 'Show prices with VAT',
        headRefName: 'vat',
        commits: checksOf([checkRun('unit', 'FAILURE')]),
      }),
    ],
  })
  await page.keyboard.press('Meta+Shift+p')
  const dialog = page.getByRole('dialog', { name: 'Pull requests' })
  await expect(dialog.getByRole('option')).toHaveCount(3)
  await expect(dialog.getByText('Waiting for your review')).toBeVisible()
  await expect(dialog.getByText('#12 · ana · checks run · approved')).toBeVisible()
  await page.keyboard.type('#7')
  await expect(dialog.getByRole('option')).toHaveCount(0)
  await expect(dialog.getByRole('status')).toHaveText('Only the 50 updated last of each kind are listed.')
  await dialog.getByRole('combobox').fill('vat')
  await expect(dialog.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')

  const panel = panelOf(hearthside)
  await expect(panel.getByRole('heading', { name: 'Show prices with VAT #20' })).toBeVisible()
  await expect(panel.getByText('CI / unit')).toBeVisible()
  // The agent has other files in front of it.
  await expect(panel.getByRole('button', { name: 'Fix CI / unit' })).toBeHidden()
  await panel.getByRole('button', { name: 'This branch' }).click()
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
})

test('nothing of the branch before after the folder switched', async ({ gitHub, hearthside }) => {
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const own = panel.getByRole('heading', { name: 'Add a basket #12' })
  await expect(own).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toBeVisible()
  await hearthside.panel('Pull request')
  await expect(panel).toBeHidden()

  gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  hearthside.git('checkout', '-qb', 'prices')
  await expect(hearthside.page.getByRole('main').getByText('prices', { exact: true }).first()).toBeVisible()
  await hearthside.panel('Pull request')
  await expect(panel.getByText('GitHub can’t be reached.')).toBeVisible()
  await expect(own).toBeHidden()
  await expect(panel.getByRole('button', { name: /^(Push|Merge…)$/ })).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Try again' })).toBeVisible()
  hearthside.git('checkout', '-q', 'basket')
  await expect(own).toBeVisible()

  // Nor the form for a new one.
  gitHub.set({ fail: null, pullRequests: [] })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  const title = panel.getByLabel('Title')
  await expect(title).toHaveValue('Add a basket')
  gitHub.set({ waitsFor: join(hearthside.home, 'answers') })
  hearthside.git('checkout', '-q', 'prices')
  await expect(panel.getByRole('status')).toHaveText('Asking GitHub…')
  await expect(title).toBeHidden()
})

test('a repo whose HEAD file does not name the branch', async ({ gitHub, hearthside }) => {
  hearthside.git('refs', 'migrate', '--ref-format=reftable')
  gitHub.set({ pullRequests: [rawPullRequest()] })
  hearthside.git('checkout', '-qb', 'offers')
  await expect(hearthside.page.getByRole('button', { name: 'Works in: Project folder, offers' })).toBeVisible()
  hearthside.git('checkout', '-q', '-')
  await expect(hearthside.page.getByRole('button', { name: 'Works in: Project folder, offers' })).toBeHidden()
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toBeVisible()
})

test('say why GitHub has no answer, and notice when it has', async ({ gitHub, hearthside }) => {
  // Once the list is there, the panel asks again by itself.
  holdChanges(hearthside, 'basket.ts')
  gitHub.set({ fail: { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' } })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByRole('status')).toContainText('Run gh auth login in the terminal.')
  await panel.getByRole('button', { name: 'Open the terminal' }).click()
  await expect(panel.getByRole('button', { name: 'Open the terminal' })).toBeHidden()

  gitHub.set({ fail: null, pullRequests: [rawPullRequest()] })
  await panel.getByRole('button', { name: 'Try again' }).click()
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
  // What is known stays while GitHub can't be reached.
  gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(panel.getByText('GitHub can’t be reached.')).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
})

test('ask again by itself while checks run', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  const withCheck = (conclusion: string | null) =>
    gitHub.set({ pullRequests: [rawPullRequest({ commits: checksOf([checkRun('unit', conclusion)]) })] })
  withCheck(null)
  // The panel also asks once the list is there, and then waits anew.
  holdChanges(hearthside, 'basket.ts')
  await page.clock.install()
  await page.reload()
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByRole('region', { name: 'Running' })).toBeVisible()
  withCheck('FAILURE')
  await page.clock.runFor(31_000)
  await expect(panel.getByRole('region', { name: 'Failing' })).toBeVisible()
  // Nothing goes on any more, so it takes longer.
  withCheck('SUCCESS')
  await page.clock.runFor(100_000)
  await expect(panel.getByRole('region', { name: 'Failing' })).toBeVisible()
  await page.clock.runFor(25_000)
  await expect(panel.getByRole('region', { name: 'Failing' })).toBeHidden()
})

test('the icon follows the checks, and leaves GitHub alone while nobody looks', async ({ gitHub, hearthside }) => {
  const { page } = hearthside
  const icon = page.getByRole('main').getByRole('toolbar', { name: 'Panels' }).getByRole('button').nth(2)
  const withCheck = (conclusion: string | null, changes = {}) =>
    gitHub.set({ pullRequests: [rawPullRequest({ commits: checksOf([checkRun('unit', conclusion)]), ...changes })] })
  const asks = () => gitHub.calls().filter(({ input }) => input.includes('fragment Brief')).length
  const isVisible = (visible: boolean) =>
    page.evaluate(
      (state) => {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
      },
      visible ? 'visible' : 'hidden',
    )
  withCheck(null)
  await page.clock.install()
  await page.reload()
  await expect(icon).toHaveAccessibleName('Pull request #12, checks run')
  await expect(icon).toHaveAttribute('title', 'Pull request #12, checks run ⌘⇧R')
  await expect(icon.locator('svg')).toHaveClass(/text-warn/)

  // The icons are there twice then.
  await hearthside.panel('Changes')
  const before = asks()
  withCheck('FAILURE')
  await page.clock.runFor(31_000)
  await expect(icon).toHaveAccessibleName('Pull request #12, checks fail')
  await expect(icon.locator('svg')).toHaveClass(/text-bad/)
  expect(asks()).toBe(before + 1)

  withCheck('SUCCESS')
  await isVisible(false)
  await page.clock.runFor(300_000)
  await expect(icon).toHaveAccessibleName('Pull request #12, checks fail')
  expect(asks()).toBe(before + 1)
  await isVisible(true)
  await expect(icon).toHaveAccessibleName('Pull request #12, checks passed')
  await expect(icon.locator('svg')).toHaveClass(/text-good/)

  gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  await page.clock.runFor(121_000)
  await expect(icon).toHaveAccessibleName('Pull request')
  await expect(icon.locator('svg')).not.toHaveClass(/text-(good|bad|warn)/)
})

test('the icon has a check once the pull request is merged here, and nothing of the branch before', async ({
  gitHub,
  hearthside,
}) => {
  const icon = hearthside.page.getByRole('main').getByRole('toolbar', { name: 'Panels' }).getByRole('button').nth(2)
  gitHub.set({ pullRequests: [rawPullRequest({ headRefOid: hearthside.git('rev-parse', 'HEAD'), commits: PASSED })] })
  await hearthside.panel('Pull request')
  await expect(icon).toHaveAccessibleName('Pull request #12, checks passed')
  await hearthside.answer(0)
  await panelOf(hearthside).getByRole('button', { name: 'Merge…' }).click()
  await expect(icon).toHaveAccessibleName('Pull request #12, merged')
  hearthside.git('checkout', '-q', 'main')
  await expect(icon).toHaveAccessibleName('Pull request')
})

test('keep a reply that is not sent yet', async ({ gitHub, hearthside }) => {
  gitHub.set(BUSY)
  await hearthside.panel('Pull request')
  // The window is another one after the restart.
  const thread = () => panelOf(hearthside).getByRole('listitem', { name: 'src/basket.ts:3' })
  const reply = () => thread().getByLabel('Your reply')
  await thread().getByRole('button', { name: 'Reply' }).click()
  await expect(reply()).toBeFocused()
  await reply().fill('Because of')
  await reply().press('Escape')
  await expect(reply()).toHaveValue('Because of')
  // To look at the code first.
  await hearthside.panel('Changes')
  await hearthside.panel('Pull request')
  await expect(reply()).toHaveValue('Because of')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await expect(reply()).toHaveValue('Because of')
  // It comes with GitHub's answer, when the user may be typing elsewhere.
  await expect(message(hearthside)).toBeFocused()
  await thread().getByRole('button', { name: 'Cancel' }).click()
  await expect(reply()).toBeHidden()
})

test('go on with a reply when somebody resolves the comment meanwhile', async ({ gitHub, hearthside }) => {
  const threads = (isResolved: boolean) =>
    gitHub.set({
      pullRequests: [
        rawPullRequest({
          reviewThreads: {
            nodes: [
              reviewThread({ isResolved }),
              reviewThread({ id: 'other', path: 'a.ts' }),
              reviewThread({ id: 'old', path: 'b.ts', isResolved: true }),
            ],
          },
        }),
      ],
    })
  threads(false)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const thread = panel.getByRole('listitem', { name: 'src/basket.ts:3' })
  const reply = thread.getByLabel('Your reply')
  await thread.getByRole('button', { name: 'Reply' }).click()
  await reply.fill('Because of the end.')
  await reply.evaluate((box: HTMLTextAreaElement) => box.setSelectionRange(7, 7))
  threads(true)
  const refresh = panel.getByRole('button', { name: 'Refresh' })
  await expect(refresh).toBeEnabled()
  // As when it asks by itself, without a click that takes the focus.
  await refresh.evaluate((button: HTMLElement) => button.click())
  await expect(thread.getByText('resolved', { exact: true })).toBeVisible()
  await expect(panel.getByRole('listitem')).toHaveCount(2)
  await expect(reply).toBeFocused()
  await hearthside.page.keyboard.type(', yes,')
  await expect(reply).toHaveValue('Because, yes, of the end.')
  // Emptied, to write it anew.
  await hearthside.page.keyboard.press('ControlOrMeta+a')
  await hearthside.page.keyboard.press('Backspace')
  await expect(reply).toHaveValue('')
  await expect(reply).toBeFocused()
  await hearthside.page.keyboard.type('It ends there.')
  await expect(reply).toHaveValue('It ends there.')
  await expect(thread.getByRole('button')).toHaveText(['basket.ts:3', 'Send', 'Cancel'])
  await thread.getByRole('button', { name: 'Send' }).click()
  await expect(thread).toBeHidden()
  expect(gitHub.changes()).toHaveLength(1)
})

test('go on after the pull request that was chosen is merged', async ({ gitHub, hearthside }) => {
  const summary = {
    number: 12,
    title: 'Add a basket',
    isDraft: false,
    author: { login: 'ana' },
    commits: { nodes: [] },
  }
  gitHub.set({ inbox: { toReview: [], mine: [summary], assigned: [] }, pullRequests: [rawPullRequest()] })
  await hearthside.page.keyboard.press('Meta+Shift+p')
  await hearthside.page.getByRole('dialog').getByRole('option').click()
  const panel = panelOf(hearthside)
  await expect(panel.getByText('Open', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'This branch' })).toBeHidden()
  // Without the last commit of the folder.
  gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED', history: [] })] })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(panel.getByText('Merged', { exact: true })).toBeVisible()
  await panel.getByRole('button', { name: 'This branch' }).click()
  await expect(panel.getByLabel('Title')).toBeVisible()
})

test('finish a review once its pull request is merged, but not when the branch went on', async ({
  gitHub,
  hearthside,
}) => {
  const { page } = hearthside
  const headRefOid = hearthside.git('rev-parse', 'HEAD')
  hearthside.git('push', '-q', 'origin', 'basket', 'basket:refs/pull/12/head')
  hearthside.git('checkout', '-q', 'main')
  gitHub.set({ pullRequests: [rawPullRequest({ headRefOid })] })
  const summary = { number: 12, title: 'Add a basket', isDraft: false, author: { login: 'ana' } }
  gitHub.set({ inbox: { toReview: [{ ...summary, commits: { nodes: [] } }], mine: [], assigned: [] } })
  await page.keyboard.press('Meta+Shift+p')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Meta+Enter')
  const panel = panelOf(hearthside)
  const finish = panel.getByRole('button', { name: 'Finish' })
  const toOwn = panel.getByRole('button', { name: 'This branch' })
  await expect(page.getByRole('button', { name: /^Works in/ })).toContainText('basket')
  await expect(panel.getByText('Open', { exact: true })).toBeVisible()
  await expect(finish).toBeHidden()
  gitHub.set({ pullRequests: [rawPullRequest({ headRefOid, state: 'MERGED' })] })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(finish).toBeVisible()
  await expect(toOwn).toBeHidden()

  const folder = join(dirname(hearthside.project), 'shop-basket')
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@e']
  execFileSync('git', [...identity, 'commit', '-q', '--allow-empty', '-m', 'More'], { cwd: folder })
  await expect(toOwn).toBeVisible()
  await expect(finish).toBeHidden()
  await expect(panel.getByText('Merged', { exact: true })).toBeVisible()
  await toOwn.click()
  await expect(panel.getByLabel('Title')).toBeVisible()
})

test('push for as long as the hooks of the repo take', async ({ gitHub: _, hearthside }) => {
  hearthside.write('.git/hooks/pre-push', '#!/bin/sh\nwhile [ ! -e .git/go-on ]; do sleep 0.1; done\n')
  chmodSync(join(hearthside.project, '.git/hooks/pre-push'), 0o755)
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByLabel('Title').fill('Sell more')
  await panel.getByRole('button', { name: 'Push and create' }).click()
  await expect(panel.getByRole('button', { name: 'Creating…' })).toBeDisabled()
  await expect(panel.getByLabel('Title')).toBeDisabled()
  await expect(panel.getByLabel('Title')).toHaveValue('Sell more')
  // Meanwhile, elsewhere.
  await hearthside.panel('Changes')
  await hearthside.panel('Pull request')
  await expect(panel.getByRole('button', { name: 'Creating…' })).toBeDisabled()
  hearthside.write('.git/go-on', '')
  await expect(panel.getByRole('heading', { name: 'Sell more #13' })).toBeVisible()
})

test('see why something failed when the panel fills the window', async ({ gitHub, hearthside }) => {
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await panel.getByRole('button', { name: 'Fill the window' }).click()
  await expect(panel.getByRole('button', { name: 'Back to draft' })).toBeVisible()
  gitHub.set({ fail: { code: 1, stderr: 'Protected by a rule' } })
  await panel.getByRole('button', { name: 'Back to draft' }).click()
  await expect(hearthside.page.getByRole('alert')).toContainText('Protected by a rule')
})

test('go from a pull request that is behind to updating its branch', async ({ gitHub, hearthside }) => {
  const { home, page } = hearthside
  hearthside.git('push', '-qu', 'origin', 'basket')
  // Somebody else pushes, and nobody fetches.
  const other = join(home, 'other')
  execFileSync('git', ['clone', '-qb', 'main', join(home, 'acme', 'shop.git'), other])
  const as = ['-c', 'user.name=T', '-c', 'user.email=t@e']
  execFileSync('git', [...as, 'commit', '-q', '--allow-empty', '-m', 'Theirs'], { cwd: other })
  execFileSync('git', ['push', '-q'], { cwd: other })
  gitHub.set({
    pullRequests: [
      rawPullRequest({ mergeStateStatus: 'BEHIND' }),
      rawPullRequest({ number: 20, title: 'Prices', headRefName: 'vat', mergeStateStatus: 'BEHIND' }),
    ],
    inbox: {
      toReview: [{ number: 20, title: 'Prices', isDraft: false, author: { login: 'ben' }, commits: checksOf([]) }],
      mine: [],
      assigned: [],
    },
  })
  await page.keyboard.press('Meta+Shift+p')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  const panel = panelOf(hearthside)
  await expect(panel.getByRole('heading', { name: 'Prices #20' })).toBeVisible()
  await expect(panel).toContainText('Behind main')
  // Its branch isn't here.
  await expect(panel.getByRole('button', { name: 'Update…' })).toBeHidden()
  await panel.getByRole('button', { name: 'This branch' }).click()
  await panel.getByRole('button', { name: 'Update…' }).click()
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await expect(changes).toContainText('1 behind origin/main')
  await expect(changes.getByRole('button', { name: 'Update', exact: true })).toBeVisible()
})

test('follow what the chat next to it commits and opens', async ({ gitHub, hearthside }) => {
  hearthside.git('reset', '-q', '--hard', 'main')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByText('Nothing is committed yet that main lacks.')).toBeVisible()
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Add a basket')
  await expect(panel.getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await expect(panel.getByLabel('Title')).toHaveValue('Add a basket')
  hearthside.git('push', '-q', 'origin', 'basket')
  await expect(panel.getByRole('button', { name: 'Create', exact: true })).toBeEnabled()

  gitHub.set({ pullRequests: [rawPullRequest()] })
  await hearthside.send('open a pull request')
  await expect(panel.getByRole('heading', { name: 'Add a basket #12' })).toBeVisible()
})

test('a commit that the first list of changes already has is in the new pull request too', async ({
  gitHub: _,
  hearthside,
}) => {
  hearthside.git('reset', '-q', '--hard', 'main')
  hearthside.write('prices.txt', 'one\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Prices')
  hearthside.git('push', '-q', 'origin', 'basket:main')
  holdChanges(hearthside, 'prices.txt')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  await expect(panel.getByText('Nothing is committed yet that main lacks.')).toBeVisible()
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Add a basket')
  hearthside.write('.git/go-on', '')
  await expect(panel.getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await expect(panel.getByLabel('Title')).toHaveValue('Add a basket')
})

test('start a branch from the panel when main is checked out', async ({ gitHub: _, hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-q', 'main')
  hearthside.write('left.txt', 'x\n')
  await message(hearthside).fill('Half a ')
  await page.keyboard.press('End')
  await page.keyboard.press('Meta+Shift+r')
  const panel = panelOf(hearthside)
  await expect(panel).toContainText('Pull requests start from another branch than main.')
  await page.keyboard.type('thought')
  await expect(message(hearthside)).toHaveValue('Half a thought')

  await panel.getByRole('button', { name: 'New branch…' }).click()
  await expect(panel.getByLabel('Branch name')).toBeFocused()
  await page.keyboard.type('basket')
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('basket')
  await panel.getByLabel('Branch name').fill('prices')
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('form', { name: 'New pull request' })).toBeVisible()
  await expect(panel).toContainText('Nothing is committed yet that main lacks.')
  expect(hearthside.git('branch', '--show-current')).toBe('prices')
  expect(hearthside.git('status', '--porcelain')).toBe('?? left.txt')
})

test('a name for a branch stays with its chat', async ({ gitHub: _, hearthside }) => {
  const { page } = hearthside
  hearthside.git('checkout', '-q', 'main')
  await hearthside.send('First')
  await expect(hearthside.transcript()).toContainText('Echo: First')
  await hearthside.panel('Pull request')
  const panel = panelOf(hearthside)
  const start = panel.getByRole('button', { name: 'New branch…' })
  await expect(start).toBeVisible()
  await page.keyboard.press('Meta+n')
  await expect(hearthside.transcript()).not.toContainText('Echo: First')
  await expect(start).toBeVisible()
  await start.click()
  await panel.getByLabel('Branch name').fill('fix-login')
  // Known already, so nothing else is shown in between.
  await hearthside.sidebar().getByText('First', { exact: true }).click()
  await expect(hearthside.transcript()).toContainText('Echo: First')
  await expect(start).toBeVisible()
  await expect(panel.getByLabel('Branch name')).toBeHidden()
})

test('go from the last commit to its pull request', async ({ gitHub: _, hearthside }) => {
  const { page } = hearthside
  // As a branch that was made from it, and main went on meanwhile.
  hearthside.git('branch', '-q', '--set-upstream-to=origin/main')
  const theirs = hearthside.git('commit-tree', '-p', 'main', '-m', 'Theirs', 'main^{tree}').trim()
  hearthside.git('push', '-q', 'origin', `${theirs}:main`)
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByText('1 commit not pushed')).toBeVisible()
  await panel.getByRole('button', { name: 'Pull request…' }).click()
  await expect(panelOf(hearthside).getByRole('button', { name: 'Push and create' })).toBeEnabled()
  await hearthside.panel('Changes')
  const row = panel.getByRole('group', { name: 'Not pushed' })
  await row.getByRole('button', { name: 'Push' }).click()
  await expect(panel.getByText('No changes')).toBeVisible()
  expect(hearthside.git('rev-parse', 'origin/basket')).toBe(hearthside.git('rev-parse', 'HEAD'))

  // The main branch has no pull request.
  hearthside.git('checkout', '-q', 'main')
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Second')
  hearthside.git('commit', '-q', '--allow-empty', '-m', 'Third')
  await expect(row).toContainText('2 commits not pushed')
  await expect(row.getByRole('button')).toHaveText('Push')
})

test('a review comment names its file and line first, however long the path is', async ({ gitHub, hearthside }) => {
  const path = 'src/checkout/components/delivery/DeliveryCostsBeforeSignIn.tsx'
  hearthside.write(path, 'export const pay = 1\n'.repeat(50))
  gitHub.set({
    pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread({ path, line: 14 })] } })],
  })
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1100, 800))
  await hearthside.panel('Pull request')
  const comment = panelOf(hearthside).getByRole('listitem', { name: `${path}:14` })
  const link = comment.getByRole('button', { name: 'DeliveryCostsBeforeSignIn.tsx:14', exact: true })
  await expect(link).toBeVisible()
  expect(await link.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(true)
  await expect(comment.getByText('src/checkout/components/delivery', { exact: true })).toBeVisible()
  await link.click()
  await expect(hearthside.page.getByRole('complementary', { name: 'Files' })).toContainText(
    'DeliveryCostsBeforeSignIn.tsx',
  )
})
