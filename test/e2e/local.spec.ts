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

test('a model that came since is in the menu, but moves nothing under the pointer', async ({ hearthside }) => {
  const { page } = hearthside
  const another = join(hearthside.home, 'another-local-model')
  const model = page.getByRole('button', { name: /^Model:/ })
  const known = page.getByRole('menuitem', { name: 'qwen3.8:27b' })
  const added = page.getByRole('menuitem', { name: 'gpt-oss:20b' })
  await model.click()
  await expect(known).toBeVisible()
  await page.keyboard.press('Escape')
  await hearthside.send('forward 2')
  await expect(hearthside.transcript()).toContainText('It is later.')

  writeFileSync(another, '')
  writeFileSync(join(hearthside.home, 'slow-local-models'), '')
  await model.click()
  await expect(known).toBeVisible()
  const opus = page.getByRole('menuitem', { name: 'Opus' })
  await expect(opus).toBeFocused()
  await known.hover()
  await expect(known).toBeFocused()
  const place = await known.boundingBox()
  rmSync(join(hearthside.home, 'slow-local-models'))
  await page.waitForTimeout(500)
  await expect(added).toHaveCount(0)
  expect(await known.boundingBox()).toEqual(place)

  await page.mouse.move(0, 0)
  await expect(added).toBeVisible()
  await expect(known).toBeFocused()
})

test('models in place of an error move nothing under the pointer', async ({ hearthside }) => {
  const signedOut = join(hearthside.home, 'signed-out')
  const slow = join(hearthside.home, 'slow-codex-models')
  writeFileSync(signedOut, '')
  await hearthside.restart()
  const { page } = hearthside
  const model = page.getByRole('button', { name: /^Model:/ })
  const codex = page.getByRole('menu', { name: 'Model' }).getByRole('group', { name: /Codex/ })
  await model.click()
  await expect(codex).toContainText('Codex is not signed in')
  await page.keyboard.press('Escape')

  // The user signed in without leaving the window.
  writeFileSync(slow, '')
  rmSync(signedOut)
  await model.click()
  const opus = page.getByRole('menuitem', { name: 'Opus' })
  await opus.hover()
  await expect(codex).toContainText('Codex is not signed in')
  const place = await opus.boundingBox()
  rmSync(slow)
  await page.waitForTimeout(500)
  expect(await opus.boundingBox()).toEqual(place)

  await page.mouse.move(0, 0)
  await expect(codex.getByRole('menuitem').first()).toBeVisible()
})

test('the models of the chat are read again on coming back after a while', async ({ hearthside }) => {
  const { page } = hearthside
  const another = join(hearthside.home, 'another-local-model')
  const model = page.getByRole('button', { name: /^Model:/ })
  await model.click()
  await page.getByRole('menuitem', { name: 'qwen3.8:27b' }).click()
  await hearthside.send('forward 2')
  await expect(hearthside.transcript()).toContainText('It is later.')
  writeFileSync(another, '')
  await page.clock.setFixedTime(Date.now() + 6 * 60_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  // The menu takes what was read less than a minute ago, so this one was read before it opened.
  await page.waitForTimeout(500)
  rmSync(another)
  await model.click()
  await expect(page.getByRole('menuitem', { name: 'gpt-oss:20b' })).toBeVisible()
})

test('a local model that names how long it can think has a choice of that', async ({ hearthside }) => {
  writeFileSync(join(hearthside.home, 'another-local-model'), '')
  await hearthside.restart()
  const { page } = hearthside
  const model = page.getByRole('button', { name: /^Model:/ })
  const effort = page.getByLabel('Effort', { exact: true })
  await model.click()
  await page.getByRole('menuitem', { name: 'qwen3.8:27b' }).click()
  await expect(model).toContainText('qwen3.8:27b')
  await expect(effort).toHaveCount(0)
  await model.click()
  await page.getByRole('menuitem', { name: 'gpt-oss:20b' }).click()
  await expect(effort).toHaveValue('low')
  await expect(page.getByTitle(/better answers, but slower\.$/)).toBeVisible()
  await effort.selectOption('high')
  await expect(effort).toHaveValue('high')
})
