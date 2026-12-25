import { expect, test } from './harness.ts'

test('the other agent reviews what one did, and what it says goes back', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')

  await page.getByLabel('Permissions').selectOption('Edit files')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  const box = page.getByLabel('Message', { exact: true })
  await expect(box).toHaveValue(/^Review the changes in this folder/)
  await expect(page.getByRole('button', { name: 'Model: GPT-6-Sol' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review with Claude' })).toBeVisible()
  await expect(page.getByLabel('Permissions')).toHaveValue('ask')
  await box.fill('one bug')
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: one bug')

  await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  await page.getByRole('option', { name: 'hello there' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'hello there' })).toBeVisible()
  await expect(box).toHaveValue('From the chat “one bug”:\n```text\nEcho: one bug\n```')
})
