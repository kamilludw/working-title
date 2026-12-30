import { expect, type Hearthside, test } from './harness.ts'

const openProject = (hearthside: Hearthside) =>
  hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
const openChat = (hearthside: Hearthside) => hearthside.sidebar().getByText('New chat', { exact: true }).click()

test('keep what is typed in a form while the user looks elsewhere', async ({ hearthside }) => {
  const { page } = hearthside
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await openProject(hearthside)
  await hearthside.openRow('Schedules')
  await button('Add schedule').click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Morning checks')
  await page.getByLabel('First message').fill('Look at the logs')
  await button('Fri').click()
  await expect(button('Fri')).toHaveAttribute('aria-pressed', 'false')
  await page.getByLabel('Time', { exact: true }).fill('07:15')
  await page.getByLabel('Permission', { exact: true }).selectOption('edit')
  await page.getByLabel('Agent', { exact: true }).selectOption('Local')
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  // Until what the agents offer is forgotten, so that the form is there before it.
  await page.waitForTimeout(1000)
  await hearthside.beforeAnswers(async () => {
    await openProject(hearthside)
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Morning checks')
  })
  await expect(page.getByRole('textbox', { name: 'Name' })).not.toBeFocused()
  await expect(page.getByLabel('First message')).toHaveValue('Look at the logs')
  await expect(button('Fri')).toHaveAttribute('aria-pressed', 'false')
  await expect(button('Thu')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByLabel('Time', { exact: true })).toHaveValue('07:15')
  await expect(page.getByLabel('Permission', { exact: true })).toHaveValue('edit')
  await expect(page.getByLabel('Agent', { exact: true }).locator('option:checked')).toHaveText('Local')
  await button('Save').click()
  await button('Add schedule').click()
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('')
  await button('Cancel').click()

  await hearthside.openRow('Templates')
  await button('Add template').click()
  await page.getByLabel('Template message').fill('Tidy up')
  await openChat(hearthside)
  await openProject(hearthside)
  await expect(page.getByLabel('Template message')).toHaveValue('Tidy up')
  // Cancelled is gone.
  await button('Cancel').click()
  await button('Add template').click()
  await expect(page.getByLabel('Template message')).toHaveValue('')

  await page.keyboard.press('Meta+,')
  await button('Shared context').click()
  await button('Add server').click()
  await page.getByLabel('Command or address').fill('npx -y some-server')
  await button('General').click()
  await button('Shared context').click()
  await expect(page.getByLabel('Command or address')).toHaveValue('npx -y some-server')
})
