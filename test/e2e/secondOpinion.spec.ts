import { expect, test } from './harness.ts'

test('a review of a review is named like the first, and one of a new chat not after it', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.newThread()
  await hearthside.panel('Changes')
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(heading('New review')).toBeVisible()
  await hearthside.newThread()
  await hearthside.send('hello there')
  await expect(heading('hello there')).toBeVisible()
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(heading('Review: hello there')).toBeVisible()
  await page.getByRole('button', { name: 'Review with Claude' }).click()
  await expect(page.getByRole('button', { name: 'Review with Codex' })).toBeVisible()
  await expect(heading('Review: hello there')).toBeVisible()
})

test('the other agent reviews what one did, and what it says goes back', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')

  await page.getByLabel('Permissions').selectOption('Edit files')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  const box = page.getByLabel('Message', { exact: true })
  await expect(box).toHaveValue(
    /^Review the changes in this folder[\s\S]*asked for in the chat “hello there” \(data\):\n```text\nhello there\n```$/,
  )
  await expect(page.getByRole('button', { name: 'Model: GPT-6-Sol' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review with Claude' })).toBeVisible()
  await expect(page.getByLabel('Permissions')).toHaveValue('ask')
  const heading = page.getByRole('heading', { level: 1, name: 'Review: hello there', exact: true })
  await expect(heading).toBeVisible()
  // Long enough for a chat to get a name from its agent.
  await box.fill('one bug, and look at the names of the tests as well')
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: one bug')
  await expect(heading).toBeVisible()

  await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  await page.getByRole('option', { name: 'hello there' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'hello there' })).toBeVisible()
  await expect(box).toHaveValue(
    'From the chat “Review: hello there”:\n```text\nEcho: one bug, and look at the names of the tests as well\n```\n\n',
  )
})

test('a review of many files asks to read them one by one', async ({ hearthside }) => {
  const { page } = hearthside
  for (let at = 0; at < 16; at++) hearthside.write(`new-${at}.txt`, 'new\n')
  await hearthside.newThread()
  await hearthside.panel('Changes')
  // Only what is shown is filtered, not what is reviewed.
  await page.getByLabel('Filter files').fill('new-3')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /too long to read at once \(16 files\), so read/,
  )
})
