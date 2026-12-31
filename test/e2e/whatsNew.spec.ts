import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, takeAsSource, test } from './harness.ts'

const NAMES = readFileSync(join(import.meta.dirname, '../../docs/new.md'), 'utf8')
  .split('\n')
  .flatMap((line) => (line.startsWith('- ') ? line.slice(2).split(': ', 1) : []))
  .toReversed()

/** As if the build had `count` lines more than were shown. Null: as from before the app told. */
const behind = async ({ page }: Hearthside, count: number | null) => {
  await page.evaluate(
    (shown) => {
      if (shown === null) localStorage.removeItem('new-shown')
      else localStorage.setItem('new-shown', String(shown))
    },
    count === null ? null : NAMES.length - count,
  )
  await page.reload()
}
const line = ({ page }: Hearthside) => page.getByRole('navigation').getByRole('button', { name: /^New: / })
const list = ({ page }: Hearthside) => page.getByRole('dialog', { name: 'What is new' })

test('say what is new until told not to', async ({ hearthside }) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  // A first install.
  await hearthside.restart()
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(line(hearthside)).toHaveCount(0)

  await behind(hearthside, 3)
  await expect(line(hearthside)).toHaveText('New: 3 things')
  await line(hearthside).click()
  await expect(list(hearthside).getByRole('listitem')).toHaveCount(3)
  await expect(list(hearthside).getByRole('listitem').first()).toContainText(NAMES[0] ?? '')
  // This isn’t the app’s own project.
  await expect(list(hearthside).getByRole('button')).toHaveCount(1)
  await hearthside.page.keyboard.press('Escape')
  await expect(line(hearthside)).toHaveText('New: 3 things')
  await line(hearthside).click()
  await list(hearthside).getByRole('button', { name: 'Don’t show again' }).click()
  await expect(line(hearthside)).toHaveCount(0)
  // By then it is on the disk.
  await hearthside.page.waitForTimeout(1_500)
  await hearthside.restart()
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(line(hearthside)).toHaveCount(0)
})

test('list the newest seven first, also for who has chats from before', async ({ hearthside }) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await behind(hearthside, 12)
  await line(hearthside).click()
  const names = list(hearthside).getByRole('listitem')
  await expect(names).toHaveCount(7)
  await list(hearthside).getByRole('button', { name: '5 more' }).click()
  await expect(names).toHaveCount(12)
  await behind(hearthside, null)
  await expect(line(hearthside)).toHaveText(`New: ${NAMES.length} things`)
})

test('ask for two to be taken out in one message', async ({ hearthside }) => {
  const { page } = hearthside
  await takeAsSource(hearthside)
  await behind(hearthside, 3)
  await line(hearthside).click()
  const names = list(hearthside).getByRole('listitem')
  await page.keyboard.press('ArrowDown')
  await expect(names.nth(0).getByRole('button')).toBeFocused()
  await page.keyboard.press('Backspace')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await expect(list(hearthside).getByRole('button', { pressed: true })).toHaveCount(2)
  await list(hearthside).getByRole('button', { name: 'Ask to take out 2' }).click()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(
    new RegExp(`^Take these out of the app:\n- ${NAMES[0]}: .+\n- ${NAMES[1]}: .+\n\n$`),
  )
  await expect(message).toBeFocused()
})
