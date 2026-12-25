import type { Locator } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

/** The last one. */
const reply = (hearthside: Hearthside) => hearthside.transcript().locator('[data-item]').last()
const say = async (hearthside: Hearthside, markdown: string, last: string) => {
  await hearthside.send(`say ${markdown}`)
  await expect(reply(hearthside)).toContainText(last)
}
const resize = (hearthside: Hearthside, width: number) =>
  hearthside.app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 760), width)
const isWide = (locator: Locator) => locator.evaluate((element) => element.scrollWidth > element.clientWidth)

test('a table keeps its words whole, and scrolls when it is wide', async ({ hearthside }) => {
  await resize(hearthside, 1100)
  await say(
    hearthside,
    [
      '| Code | Discount percentage | Minimum | Products it is for | Expires |',
      '| --- | --- | --- | --- | --- |',
      '| SUMMER25 | 25% of everything in the basket | £400.00 | Shoes, coats and everything that is on sale | 2027-01-31 |',
      '| WELCOME | 10% of the first order that is made | £20.00 | All of them | Never |',
    ].join('\n'),
    'Never',
  )
  const table = reply(hearthside).getByRole('table')
  const around = table.locator('..')
  const isWhole = (name: string) =>
    table.getByText(name, { exact: true }).evaluate((cell) => {
      const range = document.createRange()
      range.selectNodeContents(cell)
      return range.getClientRects().length === 1
    })
  for (const name of ['Minimum', 'SUMMER25', '£400.00']) expect(await isWhole(name), name).toBe(true)
  await hearthside.panel('Changes')
  await expect(hearthside.page.getByRole('complementary', { name: 'Changes' })).toBeVisible()
  for (const name of ['Minimum', 'SUMMER25', '£400.00']) expect(await isWhole(name), name).toBe(true)
  expect(await isWide(around)).toBe(true)
  expect(await isWide(hearthside.transcript().locator('..'))).toBe(false)
})
