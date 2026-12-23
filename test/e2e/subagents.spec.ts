import { expect, test } from './harness.ts'

test('follow a subagent, then read what it found', async ({ hearthside }) => {
  const main = hearthside.page.getByRole('main')
  await hearthside.send('delegate it')
  const subagent = main.locator('details', { hasText: 'Subagent' })
  await expect(subagent).toContainText('Count the files')
  await expect(subagent).toContainText('wc -l files.txt')
  await expect(main).toContainText('Three.')
  await expect(subagent).not.toContainText('wc -l files.txt')
  await subagent.locator('summary').click()
  await expect(subagent).toContainText('How many?ls\nwc -l files.txtThere are 3 files.')
})
