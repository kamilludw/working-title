import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, OPUS, SOL, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const dialog = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'Compare models' })
const rows = (hearthside: Hearthside) => dialog(hearthside).getByRole('listitem')
const resize = ({ app }: Hearthside, width: number, height: number) =>
  app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(...size), [
    width,
    height,
  ] as const)

/** What the page looks like, for a person to judge. */
const picture = async ({ page }: Hearthside, name: string) => {
  const { SHOTS } = process.env
  if (!SHOTS) return
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await page.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png` })
  }
}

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
  await picture(hearthside, 'dialog-two')

  await page.keyboard.press('Shift+Tab')
  await expect(dialog(hearthside).getByRole('button', { name: 'Add model' })).toBeFocused()
  for (const _ of [1, 2, 3]) await page.keyboard.press('Enter')
  // No more than four.
  await expect(rows(hearthside)).toHaveCount(4)
  // Another one each time, the strongest first.
  await expect(rows(hearthside).nth(2)).toContainText('Haiku 5.5')
  await picture(hearthside, 'dialog-four')
  await page.keyboard.press('Shift+Tab')
  await expect(rows(hearthside).last().getByRole('button', { name: 'Remove this model' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(rows(hearthside)).toHaveCount(3)
  await expect(dialog(hearthside).getByRole('button', { name: 'Add model' })).toBeFocused()

  // The same model as this chat's, but thinking longer.
  const last = rows(hearthside).last()
  await last.getByRole('button', { name: /^Model:/ }).press('Enter')
  // The menu puts the focus there just after it opened.
  await expect(page.getByRole('menuitem', { name: /^Haiku/ })).toBeFocused()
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
  // The menu puts the focus there just after it opened.
  await expect(page.getByRole('menuitem', { name: /^Haiku/ })).toBeFocused()
  await page.getByRole('menuitem', { name: /^Opus/ }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await last.getByLabel('Effort').selectOption('high')
  await page.keyboard.press('Meta+Enter')

  const names = [`${OPUS} low`, SOL, `${OPUS} high`]
  await expect(dialog(hearthside)).toBeHidden()
  for (const name of names) await expect(hearthside.side(name)).toContainText('Echo: Fix it')
  await picture(hearthside, 'compare-three')

  // At the smallest window the columns keep a width to read in.
  await resize(hearthside, 640, 400)
  for (const name of names) {
    await hearthside.side(name).scrollIntoViewIfNeeded()
    expect((await hearthside.side(name).boundingBox())?.width).toBeGreaterThanOrEqual(320)
    await expect(hearthside.side(name).getByRole('button', { name: `Keep ${name}’s` })).toBeInViewport({ ratio: 1 })
  }
  await picture(hearthside, 'compare-small')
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

test('try another model on the side, and merge it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('First')
  await expect(hearthside.transcript()).toContainText('Echo: First')
  writeFileSync(join(hearthside.project, 'mine.txt'), 'mine\n')
  await box(hearthside).fill('Another way')
  await page.getByRole('button', { name: 'Compare models…' }).click()
  await dialog(hearthside).getByRole('button', { name: 'Leave this chat out' }).click()
  await expect(rows(hearthside)).toHaveCount(1)
  await expect(dialog(hearthside).getByRole('button', { name: 'Remove this model' })).toHaveCount(0)
  await dialog(hearthside).getByRole('button', { name: 'Fork', exact: true }).click()

  // The fork is shown, and the main chat waits.
  await expect(page.getByRole('heading', { level: 1, name: 'First · fork' })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Another way')
  const merge = page.getByRole('button', { name: 'Merge into First', exact: true })
  await expect(merge).toBeEnabled()
  await hearthside.send('write late.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  expect(existsSync(join(hearthside.project, 'late.txt'))).toBe(false)
  await picture(hearthside, 'fork')

  // It is still known after a restart.
  await hearthside.restart()
  await resize(hearthside, 640, 400)
  const again = hearthside.page.getByRole('button', { name: 'Merge into First', exact: true })
  await expect(again).toBeInViewport({ ratio: 1 })
  await picture(hearthside, 'fork-small')
  await resize(hearthside, 1100, 760)

  // Both have it now, and not the same. Nothing is lost.
  writeFileSync(join(hearthside.project, 'late.txt'), 'by hand\n')
  await again.click()
  await expect(hearthside.page.getByRole('alert')).toContainText('Both chats changed late.txt. Nothing was merged.')
  expect(readFileSync(join(hearthside.project, 'late.txt'), 'utf8')).toBe('by hand\n')
  rmSync(join(hearthside.project, 'late.txt'))

  await hearthside.answer(1)
  await again.click()
  await hearthside.asked()
  const main = hearthside.page.getByRole('heading', { level: 1, name: 'First', exact: true })
  await expect(main).toBeVisible()
  await expect(hearthside.transcript()).toContainText(`Merged from the fork with ${SOL}, 1 file`)
  await expect(hearthside.transcript()).toContainText('Another way')
  expect(existsSync(join(hearthside.project, 'late.txt'))).toBe(true)
  await expect(hearthside.page.getByRole('button', { name: /^Merge into/ })).toHaveCount(0)
  await picture(hearthside, 'merged')

  await hearthside.transcript().getByRole('button', { name: 'Undo this' }).click()
  await hearthside.page.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => existsSync(join(hearthside.project, 'late.txt'))).toBe(false)
  expect(existsSync(join(hearthside.project, 'mine.txt'))).toBe(true)
})

test('compare a chat with a fork of it, and merge that one', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('First')
  await expect(hearthside.transcript()).toContainText('Echo: First')
  await box(hearthside).fill('Go on')
  await page.getByRole('button', { name: 'Compare models…' }).click()
  await picture(hearthside, 'dialog-talk')
  await page.keyboard.press('Enter')
  for (const name of [OPUS, SOL]) await expect(hearthside.side(name)).toContainText('Go on')
  await expect(hearthside.side(OPUS).getByRole('button', { name: `Keep ${OPUS}’s` })).toBeEnabled()
  const merge = hearthside.side(SOL).getByRole('button', { name: `Merge ${SOL}’s into First` })
  await expect(merge).toBeEnabled()
  await picture(hearthside, 'compare-fork')
  await hearthside.answer(1)
  await merge.click()
  await hearthside.asked()
  await expect(page.getByRole('heading', { level: 1, name: 'First', exact: true })).toBeVisible()
  await expect(hearthside.transcript()).toContainText(`Merged from the fork with ${SOL}`)
  await expect(page.getByRole('button', { name: 'Compare', exact: true })).toHaveCount(0)
})

test('fork with another model from the menu and from ⌘K, without a message', async ({ hearthside }) => {
  const { app, page } = hearthside
  const forking = page.getByRole('dialog', { name: 'Fork with another model' })
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('fork with')
  // There is nothing to copy yet.
  await expect(page.getByRole('option', { name: 'Fork with another model…' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await hearthside.send('First')
  await expect(hearthside.transcript()).toContainText('Echo: First')
  await box(hearthside).fill('for later')

  await app.evaluate(({ Menu }) => {
    Menu.prototype.popup = function () {
      this.items.find((item) => item.label === 'Fork with Another Model…')?.click()
    }
  })
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude First/ })
    .click({ button: 'right' })
  await expect(forking.getByRole('listitem')).toHaveCount(1)
  await picture(hearthside, 'dialog-fork')
  await page.keyboard.press('Escape')
  await expect(forking).toBeHidden()

  await page.keyboard.press('Meta+k')
  await page.keyboard.type('fork with')
  await page.keyboard.press('Enter')
  await expect(forking.getByRole('button', { name: 'Fork', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'First · fork' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Merge into First', exact: true })).toBeVisible()
  await expect(box(hearthside)).toHaveValue('')
  await expect(box(hearthside)).toBeFocused()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude First/ })
    .click()
  await expect(box(hearthside)).toHaveValue('for later')
})
