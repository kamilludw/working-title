import type { ItemStatus } from '../../src/shared/domain.ts'
import { expect, type Hearthside, test } from './harness.ts'
import { type Said, store } from './stored.ts'

const asked = (text: string): Said => [{ _tag: 'UserMessage', text }]
const said = (text: string): Said => [{ _tag: 'AgentMessage', text }]
const ran = (command: string, output: string, status: ItemStatus = 'completed'): Said => [
  { _tag: 'Command', command, output },
  status,
]
const ROWS = Array.from({ length: 2_000 }, (_, at) =>
  at === 1_000 ? '2026-03-14 | 412 | 1873 | 20418' : `2026-03-14 | ${at} | 18730 | 1`,
)
const QUERY = 'psql -c "select day, new, visits, total from days"'
const REPORT = 'We had **1,873** visits, 412 new, of 20,418 in all. Of 9,999 I know nothing.'

const number = (hearthside: Hearthside, text: string) =>
  hearthside.transcript().locator('data', { hasText: new RegExp(`^${text}$`) })
const source = (hearthside: Hearthside) => hearthside.page.getByRole('dialog', { name: 'Source' })
const underline = (hearthside: Hearthside, text: string) =>
  number(hearthside, text).evaluate((it) => getComputedStyle(it).textDecorationLine)

test('a number in an answer shows the line that it comes from, and leads to it', async ({ hearthside }) => {
  await store(hearthside, [
    asked('How many visits?'),
    ran(QUERY, ROWS.join('\n')),
    ran('cat report.md', 'nothing yet'),
    said(REPORT),
    asked('Thanks'),
    said('You are welcome.'),
  ])
  const { page } = hearthside
  // Only one whose source is known has an underline, while the pointer is on it.
  await expect(number(hearthside, '1,873')).toBeVisible()
  expect(await underline(hearthside, '1,873')).toBe('none')
  await number(hearthside, '9,999').hover()
  expect(await underline(hearthside, '9,999')).toBe('none')
  await number(hearthside, '9,999').click()
  await expect(source(hearthside)).toHaveCount(0)
  await number(hearthside, '1,873').hover()
  expect(await underline(hearthside, '1,873')).toBe('underline')

  await number(hearthside, '1,873').click()
  await expect(source(hearthside)).toContainText(`$ ${QUERY}`)
  await expect(source(hearthside)).toContainText('2026-03-14 | 412 | 1873 | 20418')
  await expect(source(hearthside).locator('mark')).toHaveText('1873')
  await page.keyboard.press('Escape')
  await expect(source(hearthside)).toHaveCount(0)

  await number(hearthside, '412').click()
  await expect(source(hearthside).locator('mark')).toHaveText('412')
  await source(hearthside).getByRole('button', { name: 'Go to step' }).click()
  await expect(source(hearthside)).toHaveCount(0)
  // The work was folded, and the line is deep in a long output.
  const seen = () =>
    page.evaluate(() => {
      const [range] = CSS.highlights.get('find-now') ?? []
      if (!(range instanceof Range)) return null
      const { bottom, top } = range.getBoundingClientRect()
      const box = range.startContainer.parentElement?.closest('pre')?.getBoundingClientRect()
      return box && top >= box.top && bottom <= box.bottom && bottom <= innerHeight ? range.toString() : null
    })
  await expect.poll(seen).toBe('2026-03-14 | 412 | 1873 | 20418')
})

test('a line that is in a step more than once is gone to where it was found', async ({ hearthside }) => {
  await store(hearthside, [
    asked('How many?'),
    ran('count', ['id-1873', ...ROWS.slice(0, 900), '1873'].join('\n')),
    said('There are 1,873.'),
  ])
  const { page } = hearthside
  await number(hearthside, '1,873').click()
  await source(hearthside).getByRole('button', { name: 'Go to step' }).click()
  const isLast = () =>
    page.evaluate(() => {
      const [range] = CSS.highlights.get('find-now') ?? []
      return range instanceof Range && range.endContainer.textContent?.slice(range.endOffset) === ''
    })
  await expect.poll(isLast).toBe(true)
})

test('a number with a source is still text that can be selected and copied', async ({ hearthside }) => {
  await store(hearthside, [asked('How many visits?'), ran(QUERY, ROWS.join('\n')), said(REPORT)])
  const { page } = hearthside
  const box = await number(hearthside, '1,873').boundingBox()
  if (!box) throw new Error('Not there')
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + 1, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width + 40, y, { steps: 5 })
  await page.mouse.move(box.x + box.width - 1, y, { steps: 5 })
  await page.mouse.up()
  await expect(source(hearthside)).toHaveCount(0)
  // What the page would give, without the clipboard of whoever uses this computer.
  const copied = await page.evaluate(() => {
    const clipboardData = new DataTransfer()
    const options = { bubbles: true, cancelable: true, clipboardData }
    document.activeElement?.dispatchEvent(new ClipboardEvent('copy', options))
    return [clipboardData.getData('text/plain'), clipboardData.getData('text/html')]
  })
  expect(copied).toEqual(['1,873', '<strong>1,873</strong>'])
})

test('a proposed plan says where its numbers come from too', async ({ hearthside }) => {
  await store(hearthside, [asked('Plan it'), ran(QUERY, ROWS.join('\n')), [{ _tag: 'Proposal', text: REPORT }]])
  await number(hearthside, '20,418').click()
  await expect(source(hearthside).locator('mark')).toHaveText('20418')
})
