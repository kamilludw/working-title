import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

type Offered = { offered: ReadonlyArray<string> | null }

/** Opens the menu of a step, which is the system's own, chooses in the main process, and resolves to all that it had. */
const chooseFrom = async ({ app }: Hearthside, pick: string, open: () => Promise<void>) => {
  await app.evaluate(({ Menu }, pick) => {
    Object.assign(globalThis, { offered: null })
    Menu.prototype.popup = function (options) {
      Object.assign(globalThis, { offered: this.items.map(({ label }) => label) })
      this.items.find(({ label }) => label === pick)?.click()
      options?.callback?.()
    }
  }, pick)
  await open()
  const offered = () => app.evaluate(() => (globalThis as unknown as Offered).offered)
  await expect.poll(offered).not.toBeNull()
  return offered()
}
const steps = (within: Locator) => within.locator('summary')

test('forbid a command from a step, for as long as the rule is there', async ({ hearthside }) => {
  const { page } = hearthside
  const transcript = hearthside.transcript()
  const card = page.getByRole('region', { name: 'Run this command?' })
  const form = page.getByRole('form', { name: 'Never run' })
  await hearthside.send('approve run cd web && pnpm run format; git add .')
  await card.getByRole('button', { name: 'Decline' }).click()
  await expect(card).toBeHidden()

  const pick = 'Never Run “pnpm format”…'
  const menu = await chooseFrom(hearthside, pick, () => steps(transcript).last().click({ button: 'right' }))
  expect(menu).toEqual(['Never Run “cd”…', pick, 'Never Run “git add”…', 'Would It Do This Again?'])
  await expect(form.getByLabel('Never run')).toHaveValue('pnpm format')
  await expect(form.getByLabel('For')).toHaveValue('project')
  await form.getByLabel('Instead').fill('Format only the files you changed.')

  // It stays while the user looks elsewhere.
  await hearthside.sidebar().getByRole('button', { name: 'New chat in' }).click()
  await expect(form).toBeHidden()
  await hearthside.sidebar().getByText('approve run cd web').click()
  await expect(form.getByLabel('Instead')).toHaveValue('Format only the files you changed.')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toBeHidden()

  await hearthside.send('approve run pnpm format')
  await expect(transcript.getByText('Something else then.')).toBeVisible()
  await expect(card).toBeHidden()
  const refused = steps(transcript).last()
  await expect(refused).toContainText('declined')
  await refused.click()
  await expect(transcript).toContainText(
    'Your rule: never run “pnpm format”. Instead: Format only the files you changed. Nothing in this line ran.',
  )

  // On the project's page: changed, then taken back.
  await hearthside.sidebar().getByText('shop', { exact: true }).click()
  const rules = page.getByRole('definition').filter({ hasText: 'Agents are refused these' })
  await rules.getByRole('button', { name: 'Change pnpm format' }).click()
  await form.getByLabel('For').selectOption('Every project')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(rules.getByRole('listitem')).toHaveText(/^pnpm format.*Every project$/)
  await rules.getByRole('button', { name: 'Let agents run pnpm format' }).click()
  await expect(rules.getByRole('listitem')).toHaveCount(0)
  await rules.getByRole('button', { name: 'Add command' }).click()
  await form.getByLabel('Never run').fill('a && b')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Write one command, such as')).toBeVisible()
  await form.getByLabel('Never run').fill('git push --force')
  await form.getByLabel('Never run').press('Enter')
  await expect(rules.getByRole('listitem')).toHaveText('git push --force')

  await hearthside.sidebar().getByText('approve run cd web').click()
  await hearthside.send('approve run pnpm format')
  await expect(card).toBeVisible()
})

test('forbid a command that still runs, with the keyboard', async ({ hearthside }) => {
  const form = hearthside.page.getByRole('form', { name: 'Never run' })
  await hearthside.send('test-run')
  await steps(hearthside.transcript()).last().focus()
  await chooseFrom(hearthside, 'Never Run “pnpm test”…', () => hearthside.page.keyboard.press('Control+Enter'))
  await expect(form.getByLabel('Never run')).toBeFocused()
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('rates.test.ts')
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('All pass.')
  await expect(form.getByLabel('Never run')).toHaveValue('pnpm test')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toBeHidden()
})

test('copy what is selected in a step', async ({ hearthside }) => {
  const { app, page } = hearthside
  await hearthside.send('approve run cat src/rates.ts')
  await page.getByRole('region', { name: 'Run this command?' }).getByRole('button', { name: 'Decline' }).click()
  // The real one takes the clipboard of whoever uses this computer.
  await app.evaluate(({ BrowserWindow }) => {
    for (const { webContents } of BrowserWindow.getAllWindows())
      webContents.copy = () => void Object.assign(globalThis, { hasCopied: true })
  })
  const line = steps(hearthside.transcript()).last().getByText('cat src/rates.ts')
  await line.selectText()
  const menu = await chooseFrom(hearthside, 'Copy', () => line.click({ button: 'right', position: { x: 12, y: 8 } }))
  expect(menu).toEqual(['Copy', 'Quote', '', 'Look Up', '', 'Never Run “cat”…', 'Would It Do This Again?'])
  expect(await app.evaluate(() => Object.hasOwn(globalThis, 'hasCopied'))).toBe(true)
  expect(await page.evaluate(() => String(getSelection()))).toBe('cat src/rates.ts')
  await expect(page.getByRole('form', { name: 'Never run' })).toBeHidden()
})

test('see whether Claude takes a step again', async ({ hearthside }) => {
  const { page } = hearthside
  const transcript = hearthside.transcript()
  const card = page.getByRole('region', { name: 'Run this command?' })
  const run = async (line: string) => {
    await hearthside.send(`approve run ${line}`)
    await card.getByRole('button', { name: 'Decline' }).click()
    await expect(card).toBeHidden()
  }
  const pick = 'Would It Do This Again?'
  const ask = () => chooseFrom(hearthside, pick, () => steps(transcript).first().click({ button: 'right' }))
  await run('gh pr create')
  await expect(transcript.getByText('Working…')).toBeHidden()
  const said = await transcript.innerText()
  const again = page.getByRole('region', { name: 'Once more' })
  const slow = join(hearthside.home, 'slow-again')
  writeFileSync(slow, '')
  expect(await ask()).toEqual(['Never Run “gh pr”…', pick])
  await expect(again).toContainText('Asking Claude four times')
  await expect(again.getByRole('listitem')).toHaveCount(0)
  // Closed, that is called off.
  await again.getByRole('button', { name: 'Close' }).click()
  await expect(again).toBeHidden()
  rmSync(slow)

  await ask()
  await expect(again).toContainText('None of it ran.')
  await expect(again.getByRole('listitem')).toHaveCount(4)
  await expect(again.getByRole('listitem').first()).toContainText('gh pr create --draft --title')
  await expect(again.getByRole('listitem').nth(1)).toContainText('“Shall it be a draft?”')
  await expect(again).not.toContainText('Your note says so.')
  await again.getByText('docs/hours.md').click()
  await expect(again).toContainText('Hours')
  await again.getByRole('button', { name: 'Close' }).click()
  await expect(again).toBeHidden()
  expect(await transcript.innerText()).toBe(said)

  const none = join(hearthside.home, 'no-agent')
  writeFileSync(none, '')
  await ask()
  await expect(again).toContainText('The fake agent did not start.')
  rmSync(none)

  // Codex can't be put back to a step.
  await hearthside.newThread()
  await page.getByRole('button', { name: 'Model:' }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).hover()
  await page.getByRole('menuitemradio', { name: '6', exact: true }).click()
  await run('gh pr create')
  expect(await ask()).toEqual(['Never Run “gh pr”…'])
})
