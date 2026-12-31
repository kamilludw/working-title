import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

const FOUND = `say One thing.\n\n\`\`\`findings
[{"file": "new.txt", "line": 1, "code": "new", "severity": "high", "summary": "Empty orders crash"}]
\`\`\``
const resize = ({ app }: Hearthside, width: number) =>
  app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 900), width)
/** What the page looks like, for a person to judge. */
const picture = async (hearthside: Hearthside, name: string, of?: Locator) => {
  const { SHOTS } = process.env
  if (!SHOTS) return
  for (const width of [1440, 1100, 640]) {
    await resize(hearthside, width)
    for (const colorScheme of ['light', 'dark'] as const) {
      await hearthside.page.emulateMedia({ colorScheme })
      await hearthside.page.waitForTimeout(300)
      await of?.scrollIntoViewIfNeeded()
      await hearthside.page.screenshot({ path: `${SHOTS}/${name}-${width}-${colorScheme}.png` })
    }
  }
  await resize(hearthside, 1440)
}
/** What the other agent does when it is asked. */
const reviewer = ({ home }: Hearthside, does: string) => writeFileSync(join(home, 'reviewer'), does)
const agree = ({ page }: Hearthside) => page.getByRole('button', { name: 'Always allow in this project' }).click()

test('the other agent reviews before the first one is done', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  const review = hearthside.sidebar().getByText('Review: reviewed please')
  hearthside.write('new.txt', 'new\n')
  reviewer(hearthside, 'hold')
  await hearthside.send('reviewed please')
  await expect(page.getByText('Let Codex review the changes?')).toBeVisible()
  await expect(page.getByText('Your code and your messages here go to OpenAI.')).toBeVisible()
  await picture(hearthside, 'review-card')
  await agree(hearthside)
  await expect(log).toContainText('Codex is reviewing the changes…')
  await expect(review).toBeVisible()
  await picture(hearthside, 'review-running')
  hearthside.goOn()
  await expect(log).toContainText('Codex reviewed the changes')
  await expect(log).toContainText('In your reply say which points you left, and why.')
  await expect(log).toContainText('Done at last.')
  await expect(log).not.toContainText('review_changes')
  await expect(review).toBeHidden()
  await picture(hearthside, 'review-done')

  // The next one shows its findings, which are dealt with in the first chat.
  reviewer(hearthside, FOUND)
  await hearthside.send('reviewed again')
  await expect(log).toContainText('Empty orders crash')
  await page.getByRole('button', { name: 'Open “Review: reviewed please”' }).last().click()
  await expect(heading('Review: reviewed please')).toBeVisible()
  await expect(page.getByText('Archived', { exact: true })).toBeVisible()
  await expect(log).toContainText('Asked for a review of the changes')
  await page.getByRole('button', { name: 'Go to it' }).click()
  await expect(heading('reviewed please')).toBeVisible()

  // The button goes back to it too.
  hearthside.write('two.txt', 'two\n')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Review again with Codex' }).click()
  await expect(heading('Review: reviewed please')).toBeVisible()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/The files were worked on since your review/)
})

test('the yes to a review is on the project’s page, until it is taken back', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const row = page.getByRole('definition').filter({ hasText: 'The bin makes agents ask again.' })
  const openPage = () => hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('approve run npm test')
  await page.getByRole('button', { name: 'Always allow npm test in this project' }).click()
  await openPage()
  await expect(row.getByRole('listitem')).toHaveText(['npm test'])

  await hearthside.sidebar().getByText('approve run npm test').click()
  await hearthside.send('reviewed please')
  await agree(hearthside)
  await expect(log).toContainText('Codex reviewed the changes')
  await openPage()
  await expect(row.getByRole('listitem')).toHaveText(['npm test', 'Codex may review the changes'])
  await picture(hearthside, 'allowed-both', row)
  await row.getByRole('button', { name: 'Ask again for npm test' }).click()
  await expect(row.getByRole('listitem')).toHaveText(['Codex may review the changes'])
  await picture(hearthside, 'allowed-review', row)
  await row.getByRole('button', { name: 'Ask again before Codex reviews' }).click()
  await expect(row.getByRole('listitem')).toHaveCount(0)

  await hearthside.sidebar().getByText('approve run npm test').click()
  await hearthside.send('reviewed again')
  await expect(page.getByText('Let Codex review the changes?')).toBeVisible()
})

test('a no, and a stop of either side', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const review = hearthside.sidebar().getByText(/^Review: /)
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  hearthside.write('new.txt', 'new\n')
  reviewer(hearthside, 'wait')
  await hearthside.send('reviewed please')
  await page.getByRole('button', { name: 'Decline', exact: true }).click()
  await expect(log).toContainText('The user said no.')
  await expect(review).toBeHidden()

  await hearthside.send('reviewed please')
  await agree(hearthside)
  await expect(log).toContainText('Codex is reviewing the changes…')
  await page.getByRole('button', { name: /^Open “Review: / }).click()
  await stop.click()
  await hearthside.sidebar().getByRole('button', { name: 'Claude reviewed please' }).click()
  await expect(log).toContainText('Codex did not finish its review')
  await expect(log).toContainText('there was no review: the user stopped it.')

  await hearthside.send('reviewed please')
  await expect(log).toContainText('Codex is reviewing the changes…')
  await stop.click()
  await expect(log).not.toContainText('Codex is reviewing the changes…')
  await expect(stop).toBeHidden()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
})
