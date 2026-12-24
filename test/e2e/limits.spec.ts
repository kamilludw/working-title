import type { Page } from '@playwright/test'
import { expect, test } from './harness.ts'

const card = (page: Page) => page.getByRole('region', { name: 'Plan limit' })
const queue = (page: Page) => page.getByRole('list', { name: 'Queue' })

test('continue by itself after a limit, also after a restart', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  let { page } = hearthside
  await expect(card(page)).toContainText('Plan limit reached (5 hours). Resets')
  await expect(hearthside.sidebar()).toContainText('Plan limit reached')
  await card(page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(page)).toContainText('Go on where you stopped.')
  await expect(hearthside.sidebar()).toContainText('Goes on at')
  await expect(card(page).getByRole('button', { name: /^Continue at/ })).toBeHidden()
  await queue(page).getByRole('button', { name: 'Delete queued' }).click()
  await expect(queue(page)).toBeHidden()
  await expect(card(page).getByRole('button', { name: /^Continue at/ })).toBeVisible()

  // Over in a few seconds: a minute is added to what the agent says.
  await hearthside.send('limit -45')
  await card(page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(page)).toBeVisible()
  await hearthside.restart()
  page = hearthside.page
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude limit 3600/ })
    .click()
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.', { timeout: 25_000 })
  await expect(card(page)).toBeHidden()
  await expect(queue(page)).toBeHidden()
})

test('continue with another agent, which gets the message that was not answered', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('limit 3600')
  await expect(card(page).getByRole('button')).toHaveText([/^Continue at/, 'Continue with Codex'])
  await card(page).getByRole('button', { name: 'Continue with Codex' }).click()
  await expect(page.getByRole('button', { name: /^Model: GPT/ })).toBeVisible()
  await expect(hearthside.transcript().getByText('limit 3600')).toHaveCount(2)
})

test('try again when the service is busy', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('busy')
  await expect(page.getByRole('region', { name: 'Temporary problem' })).toBeVisible()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: Go on where you stopped.')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden()
})

test('warn when little of the plan is left', async ({ hearthside }) => {
  const warning = hearthside.page.getByText(/^Plan limit \(5 hours\): 6% left, resets/)
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(warning).toBeHidden()
  await hearthside.send('nearly')
  await expect(warning).toBeVisible()
})

test('show the tokens of a chat and of the last days', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await page.getByRole('button', { name: 'Context and tokens' }).click()
  const used = page.getByRole('dialog', { name: 'Used in this chat' })
  await expect(used).toContainText(/11k tokens/i)
  await expect(used).toContainText(/120k from cache/i)
  await expect(used).toContainText('Worth about $0.21 at API prices')
  await page.keyboard.press('Escape')
  await expect(used).toBeHidden()

  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Usage', exact: true }).click()
  await expect(page.getByRole('row', { name: /Claude/ })).toContainText('about $0.21')
  await expect(page.getByRole('row', { name: /shop/ })).toContainText(/11k/i)
  await expect(page.getByRole('list', { name: 'Tokens per day' }).getByRole('listitem')).toHaveCount(30)
})
