import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

test('say nothing about local models until there are any', async ({ hearthside }) => {
  const none = join(hearthside.home, 'no-local-models')
  writeFileSync(none, '')
  await hearthside.restart()
  const { page } = hearthside
  const model = page.getByRole('button', { name: /^Model:/ })
  const groups = page.getByRole('menu', { name: 'Model' }).getByRole('group')
  await model.click()
  await expect(groups.getByRole('menuitem').first()).toBeVisible()
  await expect(groups).toHaveCount(2)
  await page.keyboard.press('Escape')

  // The user got one meanwhile.
  rmSync(none)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await model.click()
  await expect(page.getByRole('menuitem', { name: 'qwen3.8:27b' })).toBeVisible()
})
