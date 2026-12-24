import { expect, test } from './harness.ts'

test('an agent writes the commit message, and the user commits', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Changes')
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const message = panel.getByLabel('Commit message', { exact: true })
  const draft = panel.getByRole('button', { name: 'Let the agent write it' })
  await expect(draft).toBeDisabled()
  hearthside.write('basket.ts', 'export {}\n')
  await message.fill('about the basket')
  await draft.click()
  await expect(message).toHaveValue(/^Say what changed\n\nWritten by \w+\.$/)
  expect(hearthside.git('log', '--format=%s')).toBe('First')
  // What was there comes back.
  await panel.getByRole('button', { name: 'Back to my text' }).click()
  await expect(message).toHaveValue('about the basket')
  await expect(panel.getByRole('button', { name: 'Back to my text' })).toHaveCount(0)

  // It can be stopped, and goes on while the panel is closed.
  await message.fill('wait for it')
  await draft.click()
  await expect(message).not.toBeEditable()
  await expect(panel.getByRole('button', { name: /^Commit all/ })).toBeDisabled()
  // Both would change the message under the agent's hands.
  await expect(panel.getByRole('button', { name: 'Stash', exact: true })).toBeDisabled()
  await expect(panel.getByRole('checkbox', { name: 'Amend' })).toBeDisabled()
  await hearthside.panel('Changes')
  await hearthside.panel('Changes')
  await panel.getByRole('button', { name: 'Stop writing' }).click()
  await expect(message).toBeEditable()
  await expect(message).toHaveValue('wait for it')

  await message.fill('crash')
  await draft.click()
  await expect(panel).toContainText('The fake agent crashed.')
  await expect(message).toHaveValue('crash')
  await panel.getByRole('button', { name: 'Dismiss' }).click()
  await expect(panel).not.toContainText('The fake agent crashed.')

  await message.fill('')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Write commit')
  await page.keyboard.press('Enter')
  await expect(message).toHaveValue(/^Say what changed/)
  // Typing on doesn't start it again.
  await message.press('End')
  await message.pressSequentially(' Really.')
  await message.press('Meta+Enter')
  await expect(message).toHaveValue('')
  expect(hearthside.git('log', '-1', '--format=%s')).toMatch(/^Say what changed/)
})

test('a chat gets a short name from the agent, unless the user is faster', async ({ hearthside }) => {
  const heading = () => hearthside.page.getByRole('heading', { level: 1 })
  await hearthside.send('look at the prices of everything in the cart, and name it Check cart prices')
  await expect(heading()).toHaveText('Check cart prices')
  await hearthside.send('look at the prices of everything in the cart again, and name it Something else')
  await expect(hearthside.transcript()).toContainText('Echo: look at the prices of everything in the cart again')
  await expect(heading()).toHaveText('Check cart prices')
})
