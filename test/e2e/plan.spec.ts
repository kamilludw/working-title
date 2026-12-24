import { expect, test } from './harness.ts'

test('answer what the agent asks, also after a look elsewhere, or skip it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('ask me')
  const card = page.getByRole('form', { name: 'Questions' })
  const answer = card.getByRole('button', { name: 'Answer' })
  await expect(answer).toBeDisabled()
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await card.getByRole('checkbox', { name: 'Docs' }).check()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await page.keyboard.press('Meta+n')
  await expect(card).toBeHidden()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /ask me/ })
    .first()
    .click()
  await expect(card.getByRole('checkbox', { name: 'API' })).toBeChecked()
  // Writing something counts as choosing it.
  await card.getByRole('textbox', { name: 'Which database?' }).fill('DuckDB')
  await expect(card.getByRole('radio', { name: 'SQLite' })).not.toBeChecked()
  await page.keyboard.press('Enter')
  const main = page.getByRole('main')
  await expect(main).toContainText('You said {"db":["DuckDB"],"parts":["API","Docs"]}')
  await expect(main.locator('dl')).toHaveText('Which database?DuckDBWhich parts first?API, Docs')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()

  await hearthside.send('ask again')
  await card.getByRole('button', { name: 'Skip' }).click()
  await expect(main).toContainText('You said "decline"')
  await expect(main.locator('dl').last()).toContainText('Skipped')
})

test('plan first, change the plan, then build it here or in a new chat', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const plan = page.getByRole('switch', { name: 'Plan first' })
  await message.press('Shift+Tab')
  await expect(plan).toBeChecked()
  await hearthside.send('add search')
  const proposals = page.getByRole('region', { name: 'Proposed plan' })
  await expect(proposals).toContainText('add search')
  await hearthside.send('add fast search')
  await expect(proposals).toHaveCount(2)

  await page.getByRole('button', { name: 'In a new chat' }).click()
  await expect(message).toHaveValue(/^Carry out this plan:\n\n## Plan\n1\. add fast search/)
  await expect(plan).not.toBeChecked()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /add search/ })
    .first()
    .click()

  await page.getByRole('button', { name: 'Build it' }).click()
  await expect(page.getByRole('main')).toContainText('cho: Go ahead with this plan.')
  await expect(plan).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Build it' })).toBeHidden()
})

test('a choice that was never sent does not answer a later question with the same id', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  await hearthside.send('ask me')
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(card).toBeHidden()
  // The next session counts from the start again.
  await hearthside.send('crash')
  await expect(page.getByRole('main')).toContainText('The fake agent crashed.')
  await hearthside.send('ask otherwise')
  await expect(card.getByRole('radio', { name: 'Redis' })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Answer' })).toBeDisabled()
})
