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

test('answers that were not sent yet are still there after a reload, until nothing is asked', async ({
  hearthside,
}) => {
  const { page } = hearthside
  const own = page.getByPlaceholder('Something else').first()
  const ui = page.getByRole('checkbox', { name: 'UI' })
  await hearthside.send('ask')
  await own.fill('MariaDB')
  await ui.check()
  await page.reload()
  await expect(own).toHaveValue('MariaDB')
  await expect(ui).toBeChecked()
  const kept = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('answers-')))
  expect(await kept()).toHaveLength(1)
  await page.getByRole('button', { name: 'Answer', exact: true }).click()
  await expect(ui).toBeHidden()
  await expect.poll(kept).toHaveLength(0)
  // Also when the agent is stopped.
  await hearthside.send('ask')
  await own.fill('SQLite')
  expect(await kept()).toHaveLength(1)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(ui).toBeHidden()
  await expect.poll(kept).toHaveLength(0)
  // A password is never written down, and is forgotten too: questions have the same ids again in each session.
  const password = page.getByLabel('Which password?')
  const askInNewSession = async (crashes: number) => {
    await hearthside.send('crash')
    await expect(page.getByRole('main').getByText('The fake agent crashed.')).toHaveCount(crashes)
    await hearthside.send('ask for a password')
    await expect(password).toHaveValue('')
  }
  await askInNewSession(1)
  await password.fill('hunter2')
  expect(await kept()).toHaveLength(0)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(password).toBeHidden()
  await askInNewSession(2)
  await page.getByRole('button', { name: 'Skip' }).click()
})
