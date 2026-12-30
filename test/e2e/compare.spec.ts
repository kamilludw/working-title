import { expect, type Hearthside, OPUS, SOL, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const dialog = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'Compare models' })
const rows = (hearthside: Hearthside) => dialog(hearthside).getByRole('listitem')
const resize = ({ app }: Hearthside, width: number, height: number) =>
  app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(...size), [
    width,
    height,
  ] as const)

test('choose by keyboard which models answer, also two of one agent', async ({ hearthside }) => {
  const { page } = hearthside
  const open = page.getByRole('button', { name: 'Compare models…' })
  await expect(open).toBeDisabled()
  await box(hearthside).fill('Fix it')
  await open.focus()
  await page.keyboard.press('Enter')
  await expect(rows(hearthside)).toHaveCount(2)
  await expect(rows(hearthside).first()).toContainText('This chat')
  await expect(dialog(hearthside).getByRole('button', { name: 'Remove this model' })).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('two.png') })

  await page.keyboard.press('Shift+Tab')
  await expect(dialog(hearthside).getByRole('button', { name: 'Add model' })).toBeFocused()
  for (const _ of [1, 2, 3]) await page.keyboard.press('Enter')
  // No more than four.
  await expect(rows(hearthside)).toHaveCount(4)
  await page.screenshot({ path: test.info().outputPath('four.png') })
  await page.keyboard.press('Shift+Tab')
  await expect(rows(hearthside).last().getByRole('button', { name: 'Remove this model' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(rows(hearthside)).toHaveCount(3)
  await expect(dialog(hearthside).getByRole('button', { name: 'Add model' })).toBeFocused()

  // The same model as this chat's, but thinking longer.
  const last = rows(hearthside).last()
  await last.getByRole('button', { name: /^Model:/ }).press('Enter')
  await page.getByRole('menuitem', { name: /^Opus/ }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await last.getByLabel('Effort').selectOption('high')

  // Escape keeps all but the choice.
  await page.keyboard.press('Escape')
  await expect(dialog(hearthside)).toBeHidden()
  await expect(open).toBeFocused()
  await expect(box(hearthside)).toHaveValue('Fix it')
  await page.keyboard.press('Enter')
  await expect(rows(hearthside)).toHaveCount(2)
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Enter')
  await last.getByRole('button', { name: /^Model:/ }).press('Enter')
  await page.getByRole('menuitem', { name: /^Opus/ }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await last.getByLabel('Effort').selectOption('high')
  await page.keyboard.press('Meta+Enter')

  const names = [`${OPUS} low`, SOL, `${OPUS} high`]
  await expect(dialog(hearthside)).toBeHidden()
  for (const name of names) await expect(hearthside.side(name)).toContainText('Echo: Fix it')
  await page.screenshot({ path: test.info().outputPath('three.png') })

  // At the smallest window the columns keep a width to read in.
  await resize(hearthside, 640, 400)
  for (const name of names) {
    await hearthside.side(name).scrollIntoViewIfNeeded()
    expect((await hearthside.side(name).boundingBox())?.width).toBeGreaterThanOrEqual(320)
    await expect(hearthside.side(name).getByRole('button', { name: `Keep ${name}’s` })).toBeInViewport({ ratio: 1 })
  }
  await page.screenshot({ path: test.info().outputPath('small.png') })
  await resize(hearthside, 1200, 800)

  await hearthside
    .side(SOL)
    .getByRole('button', { name: `Open the chat with ${SOL}` })
    .click()
  await box(hearthside).fill('and tests')
  await page.getByRole('button', { name: 'Ask all' }).click()
  for (const name of names) await expect(hearthside.side(name)).toContainText('Echo: and tests')

  await hearthside.answer(1)
  await hearthside
    .side(`${OPUS} high`)
    .getByRole('button', { name: `Keep ${OPUS} high’s` })
    .click()
  await hearthside.asked()
  await expect(box(hearthside)).toBeVisible()
  await expect(hearthside.sidebar().getByRole('button', { name: /^(Claude|Codex) Fix it/ })).toHaveCount(1)

  // The next time it offers what was compared last.
  await hearthside.newThread()
  await box(hearthside).fill('Again')
  await open.click()
  await expect(rows(hearthside)).toHaveCount(3)
  await hearthside.restart()
  await box(hearthside).fill('Again')
  await hearthside.page.getByRole('button', { name: 'Compare models…' }).click()
  await expect(rows(hearthside)).toHaveCount(3)
})
