import { expect, test } from './harness.ts'

test('follow a subagent, then read what it found', async ({ hearthside }) => {
  const main = hearthside.page.getByRole('main')
  await hearthside.send('delegate it')
  const subagent = main.locator('details', { hasText: 'Subagent' })
  await expect(subagent).toContainText('Count the files')
  await expect(subagent).toContainText('wc -l files.txt')
  await expect(main).toContainText('Three.')
  await expect(subagent).not.toContainText('wc -l files.txt')
  await subagent.locator('summary').click()
  await expect(subagent).toContainText('How many?ls\nwc -l files.txtThere are 3 files.')
})

test('see which model a subagent runs on, and stop only that one', async ({ hearthside }) => {
  const main = hearthside.page.getByRole('main')
  await hearthside.send('delegate a long one')
  const subagent = main.locator('details', { hasText: 'Subagent' })
  await expect(subagent).toContainText('Count the filesHaiku 5.5 · 2 minwc -l files.txtrunning')
  await main.getByRole('button', { name: 'Stop the subagent' }).click()
  await expect(main).toContainText('I go on without it.')
  await expect(subagent).toContainText('Count the filesHaiku 5.5stopped')
  await expect(main.getByRole('button', { name: 'Stop the subagent' })).toBeHidden()
  await subagent.locator('summary').click()
  await expect(subagent).toContainText('How many?ls\nwc -l files.txt')
})

test('see how far a workflow is, there and in the overview, then stop only that', async ({ hearthside }) => {
  const main = hearthside.page.getByRole('main')
  await hearthside.send('flow it')
  const workflow = main.locator('details', { hasText: 'Workflow' })
  await expect(workflow).toContainText('review-changes2 of 6 done · 1 failed · Verify')
  await workflow.locator('summary').click()
  await expect(workflow).toContainText('Review 1 of 2authfailedThe model refusedDone: store')
  // The minutes only change now and then.
  await expect(workflow).toContainText(/Verify 1 of 4finding 2[23] mingit log -5finding 3nowDone: finding 11 waiting/)
  await hearthside.page.keyboard.press('Meta+Shift+d')
  await expect(main.getByRole('region', { name: 'Working', exact: true })).toContainText(
    'review-changes: 2 of 6 done · 1 failed · Verify',
  )
  await main.getByRole('button', { name: /flow it shop/ }).click()
  await main.getByRole('button', { name: 'Stop the workflow' }).click()
  await expect(main).toContainText('You stopped it.')
  await expect(workflow).toContainText('2 of 6 done · 1 failedstopped')
  await expect(main.getByRole('button', { name: 'Stop the workflow' })).toBeHidden()
  // It is still open from before.
  await expect(workflow).toContainText('Stopped: finding 2, finding 3, finding 4')
})
