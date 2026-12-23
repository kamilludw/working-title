import { expect, test } from './harness.ts'

test('chat with a model on this computer', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByRole('button', { name: /^Model:/ }).click()
  await page.getByRole('menuitem', { name: 'qwen3.8:27b' }).click()
  await expect(page.getByRole('button', { name: 'Model: qwen3.8:27b' })).toBeVisible()
  await hearthside.send('settings please')
  await expect(hearthside.transcript()).toContainText('"model":"qwen3.8:27b"')
  await expect(hearthside.sidebar().getByRole('img', { name: 'Local' })).toBeVisible()

  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Local models' }).click()
  await expect(page.getByText('Ollama: qwen3.8:27b')).toBeVisible()
})
