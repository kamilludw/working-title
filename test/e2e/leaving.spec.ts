import { expect, test } from './harness.ts'

test('a deleted chat can come back for a moment, and then is gone', async ({ hearthside }) => {
  const sidebar = () => hearthside.sidebar()
  await hearthside.send('wait for me')
  const row = () => sidebar().getByRole('button', { name: 'Delete wait for me' })
  await expect(row()).toBeVisible()
  await expect(sidebar()).toContainText('Working')
  await row().click()
  await expect(row()).toBeHidden()
  await expect(sidebar()).toContainText('Deleted wait for me')
  await expect(sidebar()).not.toContainText('Archived')

  await sidebar().getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(row()).toBeVisible()
  await expect(sidebar()).not.toContainText('Deleted')
  // It is open again, and its agent was stopped.
  await expect(hearthside.transcript()).toContainText('wait for me')
  await expect(sidebar()).not.toContainText('Working')

  await row().click()
  await expect(sidebar()).toContainText('Deleted wait for me')
  await hearthside.restart()
  await expect(sidebar().getByRole('button', { name: /^Threads of/ })).toBeVisible()
  await expect(row()).toHaveCount(0)
  await expect.poll(() => hearthside.page.evaluate(() => localStorage.getItem('leaving'))).toBe('[]')
  await expect(sidebar()).not.toContainText('Archived')
})

test('a deleted chat goes by itself', async ({ hearthside }) => {
  await hearthside.sidebar().getByRole('button', { name: 'Delete New thread' }).click()
  await expect(hearthside.sidebar()).toContainText('Deleted New thread')
  await expect(hearthside.sidebar()).not.toContainText('Deleted New thread')
  await expect(hearthside.sidebar()).not.toContainText('Archived')
})
