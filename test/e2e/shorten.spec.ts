import { expect, type Hearthside, test } from './harness.ts'

const ANSWER = [
  ...['# Result', 'The import is done. It has 48,213 rows, more than anybody thought there would be in it.'],
  '```sh\npnpm import --all\n```',
  '```markdown\nHi Ann. The import is done. I began it on Monday, and it took all of the week.\n\n- one\n- two\n```',
  ...[
    '1. Look at the rows.\n2. Then tell Ann about them, as she needs that.',
    'It was slow at first. Then it was fast.',
  ],
  'Nobody knows why that is, and it may well be slow again the next time that you run it. Should I look into that?',
].join('\n\n')
const shorten = async ({ page }: Hearthside) => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('Shorten the answer')
  await page.keyboard.press('Enter')
}

test('cuts a long answer down to some of its sentences, once more, and brings it back', async ({ hearthside }) => {
  const log = hearthside.transcript()
  await hearthside.send(`say ${ANSWER}`)
  const reply = log.locator('[data-item]').last()
  await expect(reply.getByRole('heading', { name: 'Result' })).toBeVisible()
  const whole = await reply.innerText()
  await shorten(hearthside)
  await expect(reply.getByRole('status')).toHaveText(/^\d+ of \d+ words$/)
  await expect(reply).toContainText('pnpm import --all')
  await expect(reply).toContainText('Should I look into that?')
  await expect(reply).not.toContainText('Then it was fast.')
  // What is copied is what is there, and the block has no mark in it.
  const copied = () => hearthside.app.evaluate(({ clipboard }) => clipboard.readText())
  await reply.getByRole('button', { name: 'Copy text' }).click()
  await expect.poll(copied).toContain('…')
  expect(await copied()).not.toContain('Then it was fast.')

  const words = await reply.getByRole('status').innerText()
  await reply.getByRole('button', { name: 'Shorter' }).click()
  await expect(reply.getByRole('status')).toHaveText(/^\d+ of \d+ words$/)
  await expect(reply.getByRole('status')).not.toHaveText(words)
  await reply.getByRole('button', { name: 'Show all' }).click()
  await expect(reply.getByRole('status')).toHaveCount(0)
  expect(await reply.innerText()).toBe(whole)
})

test('a search brings back all of it, and an agent without an answer leaves it', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send(`say ${ANSWER}`)
  const reply = log.locator('[data-item]').last()
  await expect(reply.getByRole('heading', { name: 'Result' })).toBeVisible()
  await shorten(hearthside)
  await expect(reply).not.toContainText('Then it was fast.')
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('Then it was fast')
  await expect(reply).toContainText('Then it was fast.')
  await expect(reply.getByRole('button', { name: 'Show all' })).toHaveCount(0)
  await page.keyboard.press('Escape')

  await hearthside.send(`say ${ANSWER} It ends without numbers.`)
  await expect(log.getByRole('heading', { name: 'Result' })).toHaveCount(2)
  await shorten(hearthside)
  await expect(page.getByText('Nothing was cut: the agent didn’t say what matters most.')).toBeVisible()
  await expect(log.locator('[data-item]').last()).toContainText('It ends without numbers.')
  await expect(log.locator('[data-item]').last().getByRole('status')).toHaveCount(0)
})

test('each new match brings back what was cut, also in the answer that has the last one', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send(`say ${ANSWER}`)
  const reply = log.locator('[data-item]').last()
  await expect(reply.getByRole('heading', { name: 'Result' })).toBeVisible()
  const find = page.getByRole('textbox', { name: 'Find in chat' })
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('Nobody knows')
  // The first is in what was sent.
  await expect(page.getByText('2 of 2', { exact: true })).toBeVisible()
  await shorten(hearthside)
  await expect(reply).not.toContainText('Then it was fast.')
  await find.fill('it was')
  await expect(page.getByText('4 of 4', { exact: true })).toBeVisible()
  await expect(reply).toContainText('Then it was fast.')
  await shorten(hearthside)
  await expect(reply).not.toContainText('Then it was fast.')
  await find.press('Enter')
  await expect(page.getByText('3 of 4', { exact: true })).toBeVisible()
  await expect(reply).toContainText('Then it was fast.')
  // Ending the search is no search.
  await shorten(hearthside)
  await expect(reply).not.toContainText('Then it was fast.')
  await find.press('Escape')
  await expect(find).toBeHidden()
  await expect(reply).not.toContainText('Then it was fast.')
})

test('an answer that gets shorter late leaves the view where the user went', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send(`say Top.\n\n${'More.\n\n'.repeat(60)}`)
  await expect(log).toContainText('More.')
  await hearthside.send(`say ${ANSWER}`)
  const reply = log.locator('[data-item]').last()
  await expect(reply.getByRole('heading', { name: 'Result' })).toBeVisible()
  const top = log.getByText('Top.', { exact: true })
  const late = async (meanwhile: () => Promise<void>) => {
    await hearthside.beforeAnswers(async () => {
      await shorten(hearthside)
      await expect(reply.getByRole('status')).toHaveText('Shortening…')
      await meanwhile()
    })
    await expect(reply.getByRole('status')).toHaveText(/^\d+ of \d+ words$/)
    await page.waitForTimeout(300)
  }
  await late(async () => {
    await log.hover()
    await page.mouse.wheel(0, -10_000)
    await expect(top).toBeInViewport()
  })
  await expect(top).toBeInViewport()

  await reply.getByRole('button', { name: 'Show all' }).evaluate((button: HTMLElement) => button.click())
  await expect(reply.getByRole('status')).toHaveCount(0)
  await page.getByLabel('Message', { exact: true }).click()
  await late(() => page.keyboard.type('And'))
  await expect(top).toBeInViewport()
  await reply.getByRole('button', { name: 'Show all' }).evaluate((button: HTMLElement) => button.click())
  await expect(reply.getByRole('status')).toHaveCount(0)
  // Who waits for it is taken there.
  await late(async () => {})
  await expect(top).not.toBeInViewport()
  await expect(reply.getByRole('heading', { name: 'Result' })).toBeInViewport()
})
