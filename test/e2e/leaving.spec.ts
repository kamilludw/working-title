import { expect, test } from './harness.ts'

test('a deleted chat can come back for a moment, and then is gone', async ({ hearthside }) => {
  const sidebar = () => hearthside.sidebar()
  await hearthside.send('wait for me')
  const row = () => sidebar().getByRole('button', { name: 'Delete wait for me' })
  await expect(row()).toBeVisible()
  await expect(sidebar()).toContainText('Working')
  await row().click()
  await expect(row()).toBeHidden()
  await expect(sidebar()).toContainText('Deleted wait for me')
  await expect(sidebar()).not.toContainText('Archived')

  await sidebar().getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(row()).toBeVisible()
  await expect(sidebar()).not.toContainText('Deleted')
  // It is open again, and its agent was stopped.
  await expect(hearthside.transcript()).toContainText('wait for me')
  await expect(sidebar()).not.toContainText('Working')
  await hearthside.page.getByRole('button', { name: 'Go on', exact: true }).click()
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.')

  await row().click()
  await expect(sidebar()).toContainText('Deleted wait for me')
  // As an older build kept it.
  await hearthside.page.evaluate(() => {
    const leaving = JSON.parse(localStorage.getItem('leaving') ?? '[]')
    localStorage.setItem('leaving', JSON.stringify(leaving.map(({ at: _, ...chat }: { at?: number }) => chat)))
  })
  await hearthside.restart()
  await expect(sidebar().getByRole('button', { name: /^Chats of/ })).toBeVisible()
  await expect(row()).toHaveCount(0)
  await expect.poll(() => hearthside.page.evaluate(() => localStorage.getItem('leaving'))).toBeNull()
  await expect(sidebar()).not.toContainText('Deleted')
  await expect(sidebar()).not.toContainText('Archived')
})

test('a deleted chat can still come back after the window was loaded again', async ({ hearthside }) => {
  const { page } = hearthside
  const sidebar = hearthside.sidebar()
  await hearthside.send('keep me')
  await expect(hearthside.transcript()).toContainText('Echo: keep me')
  const row = sidebar.getByRole('button', { name: 'Delete keep me' })
  await row.click()
  await expect(sidebar).toContainText('Deleted keep me')
  await page.reload()
  await sidebar.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(row).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Echo: keep me')

  await row.click()
  await expect(sidebar).toContainText('Deleted keep me')
  await page.reload()
  await expect(sidebar).toContainText('Deleted keep me')
  await expect(sidebar).not.toContainText('Deleted keep me', { timeout: 15_000 })
  await expect.poll(() => page.evaluate(() => localStorage.getItem('leaving'))).toBeNull()
  await expect(row).toHaveCount(0)
  await expect(sidebar).not.toContainText('Archived')
})

test('a deleted chat goes by itself', async ({ hearthside }) => {
  await hearthside.page.getByRole('textbox', { name: 'Message' }).fill('half a thought')
  const drafts = () =>
    hearthside.page.evaluate(() => Object.values(localStorage).filter((text) => text.includes('half a thought')).length)
  await expect.poll(drafts).toBe(1)
  await hearthside.sidebar().getByRole('button', { name: 'Delete New chat' }).click()
  await expect(hearthside.sidebar()).toContainText('Deleted New chat')
  // It could still come back.
  expect(await drafts()).toBe(1)
  await expect(hearthside.sidebar()).not.toContainText('Deleted New chat')
  await expect(hearthside.sidebar()).not.toContainText('Archived')
  expect(await drafts()).toBe(0)
})

test('a deleted chat from the archive goes back there', async ({ hearthside }) => {
  const sidebar = hearthside.sidebar()
  await hearthside.send('old one')
  await expect(hearthside.transcript()).toContainText('Echo: old one')
  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('archive this')
  await hearthside.page.keyboard.press('Enter')
  const archive = sidebar.getByRole('button', { name: 'Archived (1)' })
  await archive.click()
  await sidebar.getByRole('button', { name: 'Delete old one' }).click()
  await expect(archive).toBeHidden()
  await sidebar.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(archive).toBeVisible()
  await expect(sidebar).not.toContainText('Deleted')
})

test('a name typed in the sidebar is saved however you leave it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const sidebar = hearthside.sidebar()
  const field = sidebar.getByLabel('New name')
  const button = (name: string) => sidebar.getByRole('button', { name, exact: true })
  const type = async (old: string, name: string) => {
    await button(`Rename ${old}`).click()
    await field.fill(name)
  }
  const hideAndShow = async () => {
    await page.keyboard.press('Meta+b')
    await expect(sidebar).toBeHidden()
    await page.keyboard.press('Meta+b')
  }
  await type('hello', 'Prices')
  await hideAndShow()
  await expect(button('Rename Prices')).toBeVisible()
  await type('Prices', 'Costs')
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(button('Rename Costs')).toBeVisible()
  await type('shop', 'Store')
  await hideAndShow()
  await expect(button('Rename Store')).toBeVisible()
  await type('Costs', 'Not this')
  await page.keyboard.press('Escape')
  await hideAndShow()
  await expect(button('Rename Costs')).toBeVisible()
})
