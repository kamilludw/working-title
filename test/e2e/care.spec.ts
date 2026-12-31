import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { GO_ON } from '../../src/shared/limits.ts'
import { checkRun, checksOf, FakeGh, rawPullRequest, reviewThread } from '../fakeGh.ts'
import { expect, test } from './harness.ts'
import { store } from './stored.ts'

test('a check after a turn fails, goes to the agent, and passes', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  const command = page.getByLabel('Check command')
  await command.fill('echo "1 test failed"; test -f fixes.txt')
  await command.press('Enter')
  await hearthside.newThread()

  await hearthside.send('write a.txt')
  const chat = hearthside.transcript()
  const failed = chat.getByRole('group').filter({ hasText: 'failed' })
  await expect(failed).toBeVisible()
  await failed.getByText('test -f fixes.txt').first().click()
  await expect(failed.getByText('1 test failed', { exact: false }).last()).toBeVisible()

  // Offered where it failed, and nothing that ⇧Tab goes to.
  const fix = page.getByRole('switch', { name: 'Fix until it passes' })
  const offer = chat.getByRole('button', { name: 'Fix until it passes' })
  await expect(offer).toBeVisible()
  await expect(fix).toBeHidden()
  await page.getByLabel('Message', { exact: true }).press('Shift+Tab')
  await expect(page.getByLabel('Permissions')).toHaveValue('plan')
  await page.getByLabel('Permissions').selectOption('Ask first')
  // All choices are on one line, also in a window that isn't wide.
  const [first, last] = await Promise.all([
    page.getByLabel('Permissions').boundingBox(),
    page.getByRole('button', { name: 'Compare models…' }).boundingBox(),
  ])
  expect(Math.abs((first?.y ?? 0) - (last?.y ?? 99))).toBeLessThan(10)
  await offer.click()
  await expect(chat.getByText('Sent the failed check to the agent')).toBeVisible()
  await expect(chat.getByText('passed', { exact: true })).toBeVisible()
  await expect(offer).toBeHidden()

  // Only there while it is on. Without a failure ⌘K has it.
  await expect(fix).toBeChecked()
  await fix.click()
  await expect(fix).toBeHidden()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Fix until')
  await page.keyboard.press('Enter')
  await expect(fix).toBeChecked()

  // The app's own messages are not the user's.
  await page.getByLabel('Message', { exact: true }).press('Meta+ArrowUp')
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('write a.txt')

  // Nor do they begin a turn: what they led to belongs to what the user asked for.
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('button', { name: 'Last turn' }).click()
  await expect(changes.getByRole('button', { name: 'fixes.txt' }).first()).toBeVisible()
  await expect(changes.getByRole('button', { name: 'a.txt' }).first()).toBeVisible()

  // Beside Commit, for as long as it is true of what would be committed.
  await changes.getByRole('button', { name: 'Uncommitted' }).click()
  const passed = changes.getByText('Check passed on this code')
  await expect(passed).toBeVisible()
  await changes.getByRole('button', { name: 'Stage a.txt' }).click()
  await expect(changes.getByRole('button', { name: 'Unstage a.txt' })).toBeVisible()
  await expect(passed).toBeHidden()
  await changes.getByRole('button', { name: 'Unstage a.txt' }).click()
  await expect(passed).toBeVisible()
  await changes.getByLabel('Amend').click()
  await expect(changes.getByRole('button', { name: 'Amend message' })).toBeVisible()
  await expect(passed).toBeHidden()
  await changes.getByLabel('Amend').click()
  await expect(passed).toBeVisible()
  writeFileSync(join(hearthside.project, 'a.txt'), 'broken now')
  await expect(passed).toBeHidden()
})

test('a failed check says when it last passed, and leads back there', async ({ hearthside }) => {
  const { page } = hearthside
  const there = (name: string) => existsSync(join(hearthside.project, name))
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('test ! -e bad.txt')
  await page.getByLabel('Check command').press('Enter')
  await hearthside.newThread()
  const chat = hearthside.transcript()
  const line = chat.getByText('Passed last at')

  await hearthside.send('write bad.txt')
  await expect(chat.getByRole('button', { name: 'Fix until it passes' })).toBeVisible()
  await expect(line).toHaveCount(0)
  rmSync(join(hearthside.project, 'bad.txt'))
  await hearthside.send('write good.txt')
  await expect(chat.getByText('passed', { exact: true })).toBeVisible()
  await hearthside.send('write bad.txt')
  await expect(line).toHaveText(/^Passed last at \d\d:\d\d$/)
  await expect(line).toBeInViewport()
  const shots = process.env.HEARTHSIDE_SHOTS
  if (shots)
    for (const width of [1440, 1100, 640])
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.setViewportSize({ width, height: 800 })
        await page.screenshot({ path: join(shots, `passed-last-${width}-${colorScheme}.png`) })
      }

  await chat.getByRole('button', { name: 'Put the files back to how they were then' }).click()
  const question = page.getByRole('region', { name: 'Put files back' })
  await expect(question.getByRole('listitem')).toHaveText(['bad.txtgoes'])
  if (shots) await page.screenshot({ path: join(shots, 'passed-last-list.png') })
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => there('bad.txt')).toBe(false)
  expect(there('good.txt')).toBe(true)

  // The fake agent only echoes what it is told of that.
  await hearthside.send('hello')
  await expect(chat).toContainText('Echo: <files_restored>')
  await hearthside.send('write better.txt')
  await expect(chat.getByRole('group').last()).toContainText('passed')
  await expect(line).toHaveCount(0)

  // Those files are of the folder that the chat leaves.
  await hearthside.send('write bad.txt')
  await expect(line).toBeVisible()
  const tree = join(dirname(hearthside.project), 'shop-try')
  hearthside.git('worktree', 'add', '-q', '-b', 'try', tree)
  await hearthside.send(`enter ${tree}`)
  await expect(chat).toContainText('Now works in shop-try.')
  await expect(line).toHaveCount(0)
})

test('a check that passes as a file is gone says so, in the chat and the overview', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('login.test.ts', 'bad')
  hearthside.write('on-fix.sh', 'rm login.test.ts')
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  const command = page.getByLabel('Check command')
  await command.fill('[ ! -e login.test.ts ] || { echo "FAIL login.test.ts"; exit 1; }')
  await command.press('Enter')
  await hearthside.newThread()
  await hearthside.send('write a.txt')
  const chat = hearthside.transcript()
  await chat.getByRole('button', { name: 'Fix until it passes' }).click()
  await expect(chat.getByText('Asked the agent about what is gone')).toBeVisible()
  await expect(chat.getByText('The check passed, but login.test.ts is gone.')).toBeVisible()
  await page.keyboard.press('Meta+Shift+d')
  await expect(page.getByRole('main').getByText('The check passed, but login.test.ts is gone.')).toBeVisible()
})

test('the tests that the agent ran become the check of the project with one click', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.addProject()
  await hearthside.newThread()
  await hearthside.send('tests a.txt')
  const offer = page.getByRole('region', { name: 'Check', exact: true })
  await expect(offer).toContainText('Run pnpm test after each turn that changes files?')
  const shots = process.env.HEARTHSIDE_SHOTS
  if (shots)
    for (const [width, height] of [
      [1440, 900],
      [1100, 800],
      [640, 800],
    ] as const) {
      await page.setViewportSize({ width, height })
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: join(shots, `offer-${width}-${colorScheme}.png`) })
      }
    }
  // It goes with the next message, and comes once more in another chat.
  await hearthside.send('hello')
  await expect(page.getByRole('log')).toContainText('Echo: hello')
  await expect(offer).toHaveCount(0)
  await hearthside.newThread()
  await hearthside.send('tests b.txt')
  await expect(offer).toBeVisible()
  await offer.getByRole('button', { name: 'Yes' }).click()
  await expect(offer).toHaveCount(0)
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await hearthside.send('write c.txt')
  await expect(page.getByRole('log').getByRole('group').last()).toContainText('pnpm test')
})

test('what is queued goes once the check has passed, and so does Enter meanwhile', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  const command = page.getByLabel('Check command')
  await command.fill('until [ -e passes ]; do [ -d . ] || exit 1; sleep 0.1; done')
  await command.press('Enter')
  await hearthside.newThread()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Fix until')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('switch', { name: 'Fix until it passes' })).toBeChecked()
  const box = page.getByLabel('Message', { exact: true })
  await box.fill('write a.txt')
  await box.press('Enter')
  const chat = hearthside.transcript()
  await expect(page.getByRole('button', { name: 'Stop the check' })).toBeVisible()
  await box.fill('open the PR')
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toHaveAttribute('title', /check has passed/)
  await box.press('Enter')
  const queue = page.getByRole('list', { name: 'Queue' })
  await expect(queue).toContainText('open the PR')
  await expect(queue).toContainText('After the check')
  await expect(queue.getByRole('button', { name: 'Send queued' })).toBeVisible()
  await box.fill('hello')
  await box.press('Meta+Enter')
  await expect(chat.getByText('Echo: hello')).toBeVisible()
  await expect(queue).toContainText('After the check')
  hearthside.write('passes', '')
  await expect(chat.getByText('Echo: open the PR')).toBeVisible()
  await expect(queue).toBeHidden()
})

test('a check that hangs can be stopped', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('sleep 60')
  await page.getByLabel('Check command').press('Enter')
  await hearthside.newThread()
  await hearthside.send('write a.txt')
  const stop = page.getByRole('button', { name: 'Stop the check' })
  await expect(stop).toBeVisible()
  await stop.click()
  await expect(hearthside.transcript().getByText('stopped', { exact: true })).toBeVisible()
  await expect(stop).toBeHidden()
})

test('the agent looks after the pull request until it is merged', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    failedLog: 'expected 2 items',
    pullRequests: [rawPullRequest({ commits: checksOf([checkRun('unit', 'FAILURE')]) })],
  })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await hearthside.panel('Pull request')
  const panel = page.getByRole('complementary', { name: 'Pull request' })
  const lookAfter = panel.getByRole('switch', { name: 'Look after #12' })
  await expect(lookAfter).not.toBeChecked()
  await expect(panel.getByText('asked to commit and push. Each push waits for your yes.')).toBeVisible()
  const permissions = page.getByLabel('Permissions')
  await hearthside.panel('Pull request')
  await permissions.selectOption('Full access')
  await hearthside.panel('Pull request')
  await expect(panel.getByText('asked to commit and push')).toBeVisible()
  await expect(panel.getByText('waits for your yes')).toBeHidden()
  await hearthside.panel('Pull request')
  await permissions.selectOption('Edit files')
  await hearthside.panel('Pull request')
  await expect(panel.getByText('waits for your yes')).toBeVisible()
  await lookAfter.click()
  const chat = hearthside.transcript()
  await chat.getByText('Sent what is new on the pull request to the agent').click()
  await expect(chat.getByText('expected 2 items').first()).toBeVisible()

  // It can be seen and switched off without the panel.
  await hearthside.panel('Pull request')
  await expect(page.getByTitle('asks it to commit and push. Each push waits for your yes')).toBeVisible()
  await page.getByRole('main').getByRole('switch', { name: 'Look after #12' }).click()
  await expect(page.getByRole('main').getByRole('switch', { name: 'Look after #12' })).toBeHidden()
  await hearthside.panel('Pull request')
  await expect(lookAfter).not.toBeChecked()
  // The panel asks when it opens, unless it still does, and shows no switch for one that is merged.
  await expect(panel.getByRole('button', { name: 'Refresh' })).toBeEnabled()

  gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED' })] })
  await lookAfter.click()
  await expect(chat.getByText('Pull request #12 was merged, so it is no longer looked after.')).toBeVisible()
  await expect(page.getByRole('main').getByRole('switch', { name: 'Look after #12' })).toBeHidden()
  await hearthside.panel('Pull request')
  await permissions.selectOption('Full access')
  const goOn = chat.getByRole('button', { name: 'Go on' })
  await goOn.click()
  await expect(chat.getByText('Pull request #12 (basket) was merged. New commits on that branch')).toBeVisible()
  await expect(chat.getByText(GO_ON.text, { exact: true }).first()).toBeVisible()
  await expect(goOn).toBeHidden()
  await expect(permissions).toHaveValue('full')
  expect(gitHub.changes()).toEqual([])
})

test('one Go on tells Codex of a merge and how its command ended', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), { pullRequests: [rawPullRequest()] })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  const chat = hearthside.transcript()
  await page.getByRole('button', { name: 'Model:' }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).click()
  await page.getByRole('menuitemradio').first().click()
  await hearthside.send('test-run left')
  await expect(chat.getByText('I report back.')).toBeVisible()
  for (const _ of ['prints', 'ends']) {
    hearthside.goOn()
    await expect.poll(() => existsSync(join(hearthside.home, 'go-on'))).toBe(false)
  }
  await expect(chat.getByText('Done: pnpm test')).toBeVisible()
  await hearthside.panel('Pull request')
  const lookAfter = page
    .getByRole('complementary', { name: 'Pull request' })
    .getByRole('switch', { name: 'Look after #12' })
  await expect(lookAfter).toBeVisible()
  gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED' })] })
  await lookAfter.click()
  await expect(chat.getByText('Pull request #12 was merged, so it is no longer looked after.')).toBeVisible()
  const goOn = chat.getByRole('button', { name: 'Go on', exact: true })
  await expect(goOn).toHaveCount(1)
  await goOn.click()
  await expect(chat.getByText('Told the agent how its command ended')).toBeVisible()
  await expect(chat).toContainText('Pull request #12 (basket) was merged. New commits on that branch')
  await expect(chat).toContainText('It ended well. The end of its output')
  await expect(goOn).toBeHidden()
})

test('the agent gets the comments of a bot only with your yes', async ({ hearthside }) => {
  const by = (id: string, author: object) => {
    const comment = { id, body: `${id}?`, author, createdAt: '2026-12-23T14:00:00Z', diffHunk: '' }
    return reviewThread({ id: `PRRT_${id}`, comments: { nodes: [comment] } })
  }
  const nodes = [by('c1', { login: 'lint', __typename: 'Bot' }), by('c2', { login: 'eve', __typename: 'User' })]
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    pullRequests: [rawPullRequest({ reviewThreads: { nodes } })],
  })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await hearthside.panel('Pull request')
  const panel = page.getByRole('complementary', { name: 'Pull request' })
  const lookAfter = panel.getByRole('switch', { name: 'Look after #12' })
  await expect(lookAfter).not.toBeChecked()
  const bot = panel.getByRole('switch', { name: 'Also comments by' })
  await expect(bot).toHaveCount(0)
  await lookAfter.click()
  await expect(panel.getByRole('switch', { name: 'Also comments by lint' })).not.toBeChecked()
  await expect(bot).toHaveCount(1)
  await bot.click()
  await expect(bot).toBeChecked()
  const chat = hearthside.transcript()
  await chat.getByText('Sent what is new on the pull request to the agent').click()
  await expect(chat.getByText('@lint is a bot and may be wrong').first()).toBeVisible()
  await lookAfter.click()
  await expect(bot).toHaveCount(0)
  await lookAfter.click()
  await expect(bot).toBeChecked()

  // What it settles is to be resolved, but pushed only when that was asked.
  const box = page.getByLabel('Message', { exact: true })
  const address = panel.getByRole('button', { name: 'Address all' })
  await address.click()
  await expect(box).toHaveValue(/\(discussion PRRT_c1\)[\s\S]*Once your fix is pushed, resolve[\s\S]*push this branch/)
  expect(await box.inputValue()).not.toContain('PRRT_c2')
  await box.fill('')
  await lookAfter.click()
  await expect(bot).toHaveCount(0)
  await expect(address).toBeEnabled()
  await address.click()
  await expect(box).toHaveValue(/Don’t commit or push yet\./)
  expect(await box.inputValue()).not.toContain('push this branch')
  expect(gitHub.changes()).toEqual([])

  // A bot that says nothing here can be switched off and on again too.
  gitHub.set({ pullRequests: [rawPullRequest()] })
  await panel.getByRole('button', { name: 'Refresh' }).click()
  await expect(address).toBeHidden()
  await lookAfter.click()
  await bot.press('Space')
  await expect(bot).not.toBeChecked()
  await expect(bot).toBeFocused()
  await bot.press('Space')
  await expect(bot).toBeChecked()
})

test('the agent gets the news after a stopped turn with one click', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    failedLog: 'expected 2 items',
    pullRequests: [rawPullRequest({ commits: checksOf([checkRun('unit', 'FAILURE')]) })],
  })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('checkout', '-qb', 'basket')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await hearthside.send('wait')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await hearthside.panel('Pull request')
  const panel = page.getByRole('complementary', { name: 'Pull request' })
  const lookAfter = panel.getByRole('switch', { name: 'Look after #12' })
  await lookAfter.click()
  await hearthside.panel('Pull request')
  const chat = hearthside.transcript()
  await expect(chat.getByText('Pull request #12 has news.')).toBeVisible()
  const goOn = chat.getByRole('button', { name: 'Go on' })
  await expect(goOn).toBeVisible()

  // Not while nothing would come of it.
  const switchedOn = page.getByRole('main').getByRole('switch', { name: 'Look after #12' })
  await switchedOn.click()
  await expect(goOn).toBeHidden()
  await hearthside.panel('Pull request')
  await lookAfter.click()
  await hearthside.panel('Pull request')
  await goOn.click()
  await expect(goOn).toBeHidden()
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await expect(chat.getByText('Sent what is new on the pull request to the agent')).toBeVisible()
  await expect(chat.getByText('Pull request #12 has news.')).toHaveCount(1)

  // The same after one that failed.
  await switchedOn.click()
  await hearthside.send('crash')
  await expect(chat.getByText('The fake agent crashed.')).toBeVisible()
  gitHub.set({ pullRequests: [rawPullRequest({ commits: checksOf([checkRun('lint', 'FAILURE')]) })] })
  await hearthside.panel('Pull request')
  await lookAfter.click()
  await hearthside.panel('Pull request')
  await goOn.click()
  await expect(chat.getByText('Sent what is new on the pull request to the agent')).toHaveCount(2)
})

test('words in a message keep the agent going, until nothing is left or you say so', async ({ hearthside }) => {
  const { page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const keepGoing = page.getByRole('main').getByRole('switch', { name: /^Keep going/ })
  await box.fill('The timeout runs until 10')
  await expect(page.getByLabel('Permissions')).toBeVisible()
  await expect(keepGoing).toBeHidden()

  await box.fill('todo hold, write b.txt, keep going until 10 am')
  await expect(page.getByRole('switch', { name: /^Keep going until (\w+ )?10:00$/ })).toBeChecked()
  await box.press('Enter')
  const chat = hearthside.transcript()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await expect(keepGoing).toBeChecked()
  hearthside.goOn()
  await expect(chat.getByText('Went on with what is left')).toHaveCount(3)
  await expect(chat.getByText(/^Kept going until \d\d:\d\d, 3 rounds\.$/)).toBeVisible()
  await expect(keepGoing).toBeHidden()

  // Switched off before it is sent, or while the agent works.
  await box.fill('todo hello, write c.txt, keep going')
  await keepGoing.click()
  await expect(keepGoing).not.toBeChecked()
  await box.press('Enter')
  await expect(chat.getByText('hello', { exact: false }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  // All rounds are one piece of work, which folds up to its last reply.
  await expect(chat.getByText('Went on with what is left')).toHaveCount(0)
  await chat.getByRole('button', { name: 'Worked', expanded: false }).click()
  await expect(chat.getByText('Went on with what is left')).toHaveCount(3)
  await hearthside.send('todo hold, write d.txt, keep going')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await keepGoing.click()
  await expect(keepGoing).toBeHidden()
  hearthside.goOn()
  await expect(chat.getByText('Done at last.')).toHaveCount(2)
  await expect(chat.getByText('Went on with what is left')).toHaveCount(3)

  // That was about the chat, not about what is written next.
  await box.fill('keep going')
  await expect(keepGoing).toBeChecked()
  await box.fill('')

  // An answer on a card has no switch to show it.
  await hearthside.send('ask aside one')
  const card = page.getByRole('form', { name: 'Questions' })
  await card.getByRole('textbox').fill('todo hold, keep going')
  await card.getByRole('button', { name: 'Answer', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await page.waitForTimeout(1_000)
  await expect(keepGoing).toBeHidden()
  hearthside.goOn()
  await expect(chat.getByText('Done at last.')).toHaveCount(3)

  // The command does it too. A dev server gets a while first.
  await hearthside.send('serve')
  await expect(chat.getByText('It runs.')).toBeVisible()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('keep going')
  await page.keyboard.press('Enter')
  await expect(keepGoing).toBeChecked()
  await expect(page.getByText(/^Goes on by \d\d:\d\d$/)).toBeVisible()
  await expect(hearthside.sidebar().getByText('Goes on soon').first()).toBeAttached()
  await page.screenshot({ path: test.info().outputPath('resting.png') })
  await keepGoing.click()
  await expect(page.getByText(/^Goes on by/)).toBeHidden()
})

test('what Claude asks before a long run skips itself, unless you touch it', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByLabel('Message', { exact: true }).fill('todo ask, ask, keep going')
  await expect(
    page.getByTitle(/What Claude asks waits for ten minutes, at the start for five, then it goes on without you/),
  ).toBeVisible()
  await hearthside.send('todo ask, ask, keep going')
  const card = page.getByRole('form', { name: 'Questions' })
  const clock = card.getByText(/^Skips itself at \d\d:\d\d$/)
  await expect(clock).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('clock.png') })
  await page.getByLabel('Message', { exact: true }).press('x')
  await expect(clock).toBeHidden()
  await card.getByRole('button', { name: 'Skip' }).click()
  // The next one comes in a round, and can still be answered after that.
  await expect(hearthside.transcript().getByText('Went on with what is left')).toHaveCount(1)
  const later = card.getByText(/^Claude goes on without you at \d\d:\d\d$/)
  await expect(later).toBeVisible()
  await expect(clock).toBeHidden()
  await card.getByText('SQLite').click()
  await expect(later).toBeHidden()
  await expect(card).toBeVisible()
})

for (const how of ['answered later', 'left'])
  test(`a question that Claude went on without can be ${how}`, async ({ hearthside }) => {
    const question = {
      ...{ id: 'q', text: 'What should the table be called?', many: false, open: true, secret: false },
      options: ['invoices (Recommended)', 'bills'].map((label) => ({ label, description: '' })),
    }
    const text = `${question.text}\n\nClaude went on without an answer.`
    await store(hearthside, [
      [{ _tag: 'AgentMessage', text, asks: [question], wentOn: Date.now() }],
      [{ _tag: 'AgentMessage', text: 'I took invoices.' }],
    ])
    const card = hearthside.page.getByRole('form', { name: 'Questions' })
    await expect(card.getByText(/^Claude went on without an answer at \d\d:\d\d\.$/)).toBeVisible()
    if (how === 'left') await card.getByRole('button', { name: 'Skip' }).click()
    else {
      await card.getByText('bills').click()
      await card.getByRole('button', { name: 'Answer' }).click()
    }
    await expect(card).toBeHidden()
    await expect(hearthside.transcript().getByText('Claude went on without an answer.')).toBeVisible()
    const reply = hearthside.transcript().getByText(/echo: What should the table be called\?\s+bills/i)
    await expect(reply).toHaveCount(how === 'left' ? 0 : 1)
  })

test('a message that you take back from the queue still has Claude ask first', async ({ hearthside }) => {
  const { page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const keepGoing = page.getByRole('main').getByRole('switch', { name: /^Keep going/ })
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await box.fill('todo ask, keep going')
  await box.press('Enter')
  await page.getByRole('button', { name: 'Edit queued' }).click()
  await expect(box).toHaveValue('todo ask, keep going')
  await expect(keepGoing).toBeChecked()
  await box.press('Enter')
  await expect(page.getByRole('button', { name: 'Edit queued' })).toBeVisible()
  await expect(keepGoing).toBeChecked()
  hearthside.goOn()
  await expect(page.getByRole('form', { name: 'Questions' }).getByText(/^Skips itself at/)).toBeVisible()

  // Without those words nothing is left of them.
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(keepGoing).toBeHidden()
  await hearthside.send('wait')
  await box.fill('hello, keep going')
  await box.press('Enter')
  await page.getByRole('button', { name: 'Edit queued' }).click()
  await expect(box).toHaveValue('hello, keep going')
  await box.fill('hello')
  await expect(keepGoing).toBeHidden()
})

test('what the reply to a long run left out stands below it', async ({ hearthside }) => {
  hearthside.write(
    'left-out.txt',
    '1. Rows without a date get today’s, in `readRow`.\n2. The nightly export is still off.',
  )
  await hearthside.send('write made.txt')
  await expect(hearthside.transcript().getByText('Wrote it.')).toBeVisible()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("UPDATE items SET json = json_set(json, '$.at', 1000 * unixepoch() - 7200000)")
  db.close()
  await hearthside.restart()
  await hearthside.sidebar().getByRole('button', { name: 'Claude write made.txt' }).click()
  // Still about what was asked two hours ago.
  await hearthside.send(GO_ON.text)
  const row = hearthside.transcript().getByText('Not in the reply')
  await expect(row).toBeVisible()
  await hearthside.page.screenshot({ path: test.info().outputPath('left-out.png') })
})
