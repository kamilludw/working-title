import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const ASKS = 'Ask Claude to do something'
const shows = (hearthside: Hearthside, words: string) => expect(box(hearthside)).toHaveAttribute('placeholder', words)

test('take over what Claude guesses that you write next', async ({ hearthside }) => {
  const { page } = hearthside
  const mine = hearthside.transcript().getByText('commit this', { exact: true })
  await shows(hearthside, ASKS)
  await hearthside.send('guess commit this')
  await shows(hearthside, 'commit this')
  // It is no text of yours yet.
  await box(hearthside).press('Enter')
  await box(hearthside).press('Meta+Enter')
  await expect(box(hearthside)).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await box(hearthside).press('x')
  await expect(box(hearthside)).toHaveValue('x')
  await box(hearthside).press('Tab')
  await expect(box(hearthside)).not.toBeFocused()
  await expect(box(hearthside)).toHaveValue('x')
  await box(hearthside).fill('')
  await shows(hearthside, 'commit this')
  await box(hearthside).press('ArrowRight')
  await expect(box(hearthside)).toHaveValue('commit this')
  await box(hearthside).fill('')

  // Another chat doesn't get it.
  await hearthside.newThread()
  await shows(hearthside, ASKS)
  await hearthside.sidebar().getByRole('button', { name: 'Claude guess commit this' }).click()
  await expect(box(hearthside)).toHaveValue('')
  await shows(hearthside, 'commit this')
  await box(hearthside).press('Tab')
  await expect(box(hearthside)).toHaveValue('commit this')
  await expect(box(hearthside)).toBeFocused()
  await expect(mine).toHaveCount(0)
  await box(hearthside).press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: commit this')
  await shows(hearthside, ASKS)
})

test('a guess gives way to all else that could come next', async ({ hearthside }) => {
  const { page } = hearthside
  const guess = async () => {
    await hearthside.send('guess commit this')
    await shows(hearthside, 'commit this')
  }
  await guess()
  await box(hearthside).press('Shift+Tab')
  await shows(hearthside, ASKS)
  await box(hearthside).press('Tab')
  await expect(box(hearthside)).toHaveValue('')
  await expect(box(hearthside)).not.toBeFocused()
  await box(hearthside).press('Shift+Tab')
  await shows(hearthside, 'commit this')

  await box(hearthside).evaluate(async (element) => {
    const canvas = document.createElement('canvas')
    canvas.getContext('2d')?.fillRect(0, 0, 9, 9)
    const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([image ?? ''], 'a.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
  await expect(page.getByRole('button', { name: 'Remove image' })).toBeVisible()
  await shows(hearthside, ASKS)
  await page.getByRole('button', { name: 'Remove image' }).click()
  await shows(hearthside, 'commit this')

  // Its replies are the better guess, and one of the two is enough.
  await hearthside.send('guess commit this asks')
  await expect(page.getByRole('region', { name: 'Replies' })).toBeVisible()
  await shows(hearthside, ASKS)
  await page.getByRole('button', { name: 'Nothing to answer' }).click()
  await shows(hearthside, 'commit this')

  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await shows(hearthside, ASKS)
  await hearthside.send('later')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('list', { name: 'Queue' })).toContainText('later')
  await shows(hearthside, ASKS)
})

test('a guess waits for the check', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('until [ -e passes ]; do [ -d . ] || exit 1; sleep 0.1; done')
  await page.getByLabel('Check command').press('Enter')
  await hearthside.newThread()
  await hearthside.send('guess commit this writes')
  await expect(page.getByRole('button', { name: 'Stop the check' })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Done.')
  await shows(hearthside, ASKS)
  hearthside.write('passes', '')
  await shows(hearthside, 'commit this')
})

test('turn guesses off in Settings', async ({ hearthside }) => {
  const { page } = hearthside
  const settings = page.getByRole('region', { name: 'Anthropic' })
  const guesses = settings.getByRole('switch', { name: 'Guess your next message' })
  await hearthside.send('guess commit this')
  await shows(hearthside, 'commit this')
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Anthropic' }).click()
  await expect(settings).toContainText(/Each guess is a small request.*your plan/)
  await expect(guesses).toBeChecked()
  await guesses.click()
  await expect(guesses).not.toBeChecked()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await shows(hearthside, ASKS)
  await hearthside.send('guess go on')
  await expect(hearthside.transcript()).toContainText('guess go on')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await shows(hearthside, ASKS)
})

test('guesses that Claude’s own settings turned off stay off', async ({ hearthside }) => {
  const { page } = hearthside
  writeFileSync(join(hearthside.home, 'no-guesses'), '')
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Anthropic' }).click()
  const settings = page.getByRole('region', { name: 'Anthropic' })
  // As after the user was in an editor.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(settings).toContainText('Turned off in Claude’s own settings, so it stays off.')
  const guesses = settings.getByRole('switch', { name: 'Guess your next message' })
  await expect(guesses).toBeDisabled()
  await expect(guesses).not.toBeChecked()
})
