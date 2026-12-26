import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, withHeldGit } from './harness.ts'

test('put files back, undo that, and start a new thread from an earlier message', async ({ hearthside }) => {
  const { page } = hearthside
  const file = join(hearthside.project, 'a.txt')
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await hearthside.send('write a.txt second')
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt second')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo.first()).toBeEnabled()

  await undo.last().click()
  const question = page.getByRole('region', { name: 'Put files back' })
  await expect(question).toContainText('a.txtchanges back')
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect(hearthside.transcript()).toContainText('Put 1 file back as before “write a.txt second”')
  // It is noted before the first file changes.
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt first')

  await page.getByRole('button', { name: 'Undo this' }).click()
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt second')
  await expect(hearthside.transcript()).toContainText('Put 1 file back again')
  await undo.first().click()
  await expect(question).toContainText('a.txtgoes')
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => existsSync(file)).toBe(false)

  await page.getByRole('button', { name: 'New chat from here' }).last().click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/· fork$/)
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('write a.txt second')
  await expect(hearthside.transcript()).toContainText('write a.txt first')
  await expect(hearthside.transcript()).not.toContainText('write a.txt second')
})

test('the undo arrow says that it looks', async ({ hearthside }) => {
  const held = await withHeldGit(hearthside, '*--no-renames*')
  const { page } = hearthside
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo).toBeEnabled()
  writeFileSync(held, '')
  await undo.click()
  await expect(undo).toHaveAttribute('aria-busy', 'true')
  await expect(undo).toHaveCSS('opacity', '0.4')
  await expect(undo).toBeFocused()
  rmSync(held)
  await expect(page.getByRole('region', { name: 'Put files back' })).toBeVisible()
  await expect(undo).toHaveAttribute('aria-busy', 'false')
})
