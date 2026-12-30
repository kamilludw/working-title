import { expect, test } from './harness.ts'

test('an agent looks in earlier chats, and one click opens what it read', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('the upload worker hangs at night')
  await expect(hearthside.transcript()).toContainText('Echo: the upload worker hangs')
  await page.keyboard.press('Meta+n')
  await expect(hearthside.transcript()).not.toContainText('Echo')
  await hearthside.send('recall worker hangs')
  await expect(hearthside.transcript()).toContainText('From “the upload worker hangs at night”')
  await hearthside.transcript().getByText('Looked in earlier chats').click()
  await expect(hearthside.transcript()).toContainText('Looked for “worker hangs” in earlier chats')
  await expect(hearthside.transcript()).toContainText('Read “the upload worker hangs at night”')
  await hearthside.transcript().getByRole('button', { name: 'Open “the upload worker hangs at night”' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: the upload worker hangs')
  await expect(hearthside.transcript()).not.toContainText('recall')
})
