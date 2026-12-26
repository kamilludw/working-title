import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkRun, checksOf, FakeGh, rawPullRequest } from '../fakeGh.ts'
import { expect, test } from './harness.ts'

test('a check after a turn fails, goes to the agent, and passes', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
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

  // Switched on after the failure, it goes at once.
  await page.getByRole('switch', { name: 'Fix until it passes' }).click()
  await expect(chat.getByText('Sent the failed check to the agent')).toBeVisible()
  await expect(chat.getByText('passed', { exact: true })).toBeVisible()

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

test('a check that hangs can be stopped', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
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
  const asked = gitHub.calls().length
  await hearthside.panel('Pull request')
  await expect(lookAfter).not.toBeChecked()
  // The panel asks once more when it opens, and shows no switch for one that is merged.
  await expect.poll(() => gitHub.calls().length).toBeGreaterThan(asked)

  gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED' })] })
  await lookAfter.click()
  await expect(chat.getByText('Pull request #12 was merged, so it is no longer looked after.')).toBeVisible()
  await expect(page.getByRole('main').getByRole('switch', { name: 'Look after #12' })).toBeHidden()
  expect(gitHub.changes()).toEqual([])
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
