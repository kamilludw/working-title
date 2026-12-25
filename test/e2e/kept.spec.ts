import { expect, test } from './harness.ts'

test('a template from a message is still being written after a look at another chat', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.newThread()
  await hearthside.send('other')
  await expect(hearthside.transcript()).toContainText('Echo: other')
  const away = async () => {
    await page.keyboard.press('Meta+2')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('hello')
    await expect(form).toBeHidden()
    await page.keyboard.press('Meta+1')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('other')
    await expect(hearthside.transcript()).toContainText('Echo: other')
  }
  const form = page.getByRole('form', { name: 'Template' })
  await page.getByRole('button', { name: 'Save as template' }).click()
  await form.getByLabel('Name').fill('Mine')
  await form.getByLabel('Template message').fill('A long text')
  await form.getByLabel('For').selectOption('shop')
  await away()
  await expect(form.getByLabel('Name')).toHaveValue('Mine')
  await expect(form.getByLabel('Template message')).toHaveValue('A long text')
  await expect(form.locator('select option:checked')).toHaveText('shop')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  // Cancelled is gone, and one that is as it was doesn't come back.
  await form.getByRole('button', { name: 'Cancel' }).click()
  await away()
  await expect(form).toBeHidden()
  await page.getByRole('button', { name: 'Save as template' }).click()
  await expect(form.getByLabel('Name')).toHaveValue('')
  await away()
  await expect(form).toBeHidden()
})
