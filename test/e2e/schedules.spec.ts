import { expect, test } from './harness.ts'

test('schedule a chat, run it now, switch it off and delete it', async ({ hearthside }) => {
  const { page } = hearthside
  const project = hearthside.sidebar().getByRole('button', { name: 'shop', exact: true })
  await project.click()
  await page.getByRole('button', { name: 'Add schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Morning checks')
  await page.getByLabel('First message').fill('settings please')
  await page.getByRole('button', { name: 'Fri', exact: true }).click()
  await page.getByLabel('Time', { exact: true }).fill('07:15')
  await page.getByLabel('Permission', { exact: true }).selectOption('edit')
  await page.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'Morning checks' })
  await expect(row).toContainText('07:15')
  await row.getByRole('button', { name: 'Run Morning checks now' }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Morning checks · / })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('"permission":"edit"')

  await hearthside.restart()
  await hearthside.page.getByRole('button', { name: 'shop', exact: true }).click()
  const again = hearthside.page.getByRole('listitem').filter({ has: hearthside.page.getByRole('switch') })
  await again.getByRole('switch').click()
  await expect(again).toContainText('Off')
  await again.getByRole('button', { name: 'Delete Morning checks' }).click()
  await expect(again).toBeHidden()
})
