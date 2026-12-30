import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Hearthside, test } from './harness.ts'

const part = (hearthside: Hearthside, n: number) => hearthside.transcript().getByText(`Part ${n}.`, { exact: true })
const jump = (hearthside: Hearthside) => hearthside.page.getByRole('button', { name: 'Jump to latest' })
const scroller = (hearthside: Hearthside) => hearthside.transcript().locator('xpath=..')
const top = (hearthside: Hearthside) => scroller(hearthside).evaluate(({ scrollTop }) => scrollTop)
/** How far below the top edge a part is. */
const placeOf = async (hearthside: Hearthside, n: number, answer = 0) => {
  const [it, area] = [await part(hearthside, n).nth(answer).boundingBox(), await scroller(hearthside).boundingBox()]
  return it && area ? Math.round(it.y - area.y) : Number.NaN
}
const beginsAtTop = (hearthside: Hearthside) => expect.poll(() => placeOf(hearthside, 1)).toBe(12)
const resize = (hearthside: Hearthside, width: number, height: number) =>
  hearthside.app.evaluate(
    ({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0]?.setSize(width, height),
    [width, height] as const,
  )
const stop = (hearthside: Hearthside) => hearthside.page.getByRole('button', { name: 'Stop', exact: true })

for (const [name, prepare] of [
  ['', async () => {}],
  [' in a narrow window', (hearthside: Hearthside) => resize(hearthside, 420, 700)],
  [' beside a panel', (hearthside: Hearthside) => hearthside.panel('Files')],
] as const)
  test(`a long answer stays at its first line as it is written${name}`, async ({ hearthside }) => {
    await prepare(hearthside)
    await hearthside.send('grow 90 more')
    await expect(part(hearthside, 90)).toBeAttached()
    await beginsAtTop(hearthside)
    await expect(jump(hearthside)).toBeVisible()
    const before = await top(hearthside)
    hearthside.goOn()
    await expect(part(hearthside, 110)).toBeAttached()
    await expect(stop(hearthside)).toBeHidden()
    expect(await top(hearthside)).toBe(before)

    // One that fits ends at its end.
    await hearthside.send('grow 5')
    await expect(part(hearthside, 5).last()).toBeInViewport()
    await expect(stop(hearthside)).toBeHidden()
    await expect(jump(hearthside)).toBeHidden()
  })

test('nothing but you moves a long answer once its turn is over', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send('grow 90 leave')
  await beginsAtTop(hearthside)
  await expect(stop(hearthside)).toBeHidden()
  const before = await top(hearthside)
  await page.getByLabel('Message', { exact: true }).fill('line\n'.repeat(10))
  await page.waitForTimeout(300)
  expect(await top(hearthside)).toBe(before)
  await page.getByLabel('Message', { exact: true }).fill('')
  await page.getByRole('button', { name: /^Stop / }).click()
  await expect(log).toContainText('Woke up.')
  await page.waitForTimeout(300)
  expect(await top(hearthside)).toBe(before)
  await jump(hearthside).click()
  await expect(log.getByText('Woke up.')).toBeInViewport()
})

test('an answer that only “Working…” left no room is followed again after its turn', async ({ hearthside }) => {
  const send = async () => {
    await hearthside.send('grow 13 end')
    await expect(part(hearthside, 13)).toBeAttached()
  }
  await send()
  hearthside.goOn()
  await expect(stop(hearthside)).toBeHidden()
  const [width = 0, height = 0] = await hearthside.app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize() ?? [],
  )
  const free = await hearthside
    .transcript()
    .evaluate((log) => (log.parentElement?.getBoundingClientRect().bottom ?? 0) - log.getBoundingClientRect().bottom)
  // Then its first line is 4 px further down than where it is held.
  await resize(hearthside, width, Math.round(height - free - (await placeOf(hearthside, 1)) + 12 + 4))

  await hearthside.newThread()
  await send()
  await expect(jump(hearthside)).toBeVisible()
  await beginsAtTop(hearthside)
  hearthside.goOn()
  await expect(stop(hearthside)).toBeHidden()
  await expect.poll(() => placeOf(hearthside, 1)).toBe(16)
  await hearthside.page.getByLabel('Message', { exact: true }).fill('line\n'.repeat(12))
  await expect(part(hearthside, 1)).not.toBeInViewport()
  await expect(part(hearthside, 13)).toBeInViewport()
  await expect(jump(hearthside)).toBeHidden()
})

test('an answer that fits stays at its end when what you type leaves it less room', async ({ hearthside }) => {
  await resize(hearthside, 1200, 530)
  await hearthside.send('grow 9')
  await expect(part(hearthside, 9)).toBeAttached()
  await expect(stop(hearthside)).toBeHidden()
  await expect(part(hearthside, 1)).toBeInViewport()
  await hearthside.page.getByLabel('Message', { exact: true }).fill('line\n'.repeat(12))
  await expect(part(hearthside, 1)).not.toBeInViewport()
  await expect(part(hearthside, 9)).toBeInViewport()
  await expect(jump(hearthside)).toBeHidden()
})

test('a queued message and its answer leave a long answer where it is', async ({ hearthside }) => {
  await hearthside.send('grow 90 end')
  await beginsAtTop(hearthside)
  await hearthside.send('say Second answer.')
  // Sending goes to the end, and there it stays.
  await expect(part(hearthside, 90)).toBeInViewport()
  hearthside.goOn()
  await expect(hearthside.transcript().getByText('Second answer.')).toBeInViewport()

  await hearthside.send('hold')
  await hearthside.send('grow 90 end')
  await hearthside.send('say Fourth answer.')
  hearthside.goOn()
  await expect(part(hearthside, 90)).toHaveCount(2)
  await expect.poll(() => placeOf(hearthside, 1, 1)).toBe(12)
  const before = await top(hearthside)
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Fourth answer.')
  await hearthside.page.waitForTimeout(300)
  expect(await top(hearthside)).toBe(before)
})

test('a long remark gives way to what comes after it in its turn', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  for (const [word, text] of [
    ['run', 'make test'],
    ['fail', 'It broke.'],
    ['ask', 'Allow once'],
  ] as const) {
    await hearthside.newThread()
    await hearthside.send(`grow 90 ${word}`)
    await expect(part(hearthside, 90)).toBeAttached()
    await beginsAtTop(hearthside)
    hearthside.goOn()
    await expect(log.getByText(text)).toBeInViewport()
    await expect(jump(hearthside)).toBeHidden()
    if (word === 'run') hearthside.goOn()
  }

  // More words are a new answer, with a first line of its own.
  await hearthside.newThread()
  await hearthside.send('grow 90 again')
  await expect(part(hearthside, 90)).toBeAttached()
  await beginsAtTop(hearthside)
  hearthside.goOn()
  await expect(part(hearthside, 90)).toHaveCount(2)
  await expect(stop(hearthside)).toBeHidden()
  await expect.poll(() => placeOf(hearthside, 1, 1)).toBe(12)

  // The next round of a chat that is kept going is more of the same.
  await hearthside.newThread()
  await hearthside.send('todo grow 90 end, say Round two., keep going')
  await expect(part(hearthside, 90)).toBeAttached()
  await beginsAtTop(hearthside)
  hearthside.goOn()
  await expect(log.getByText('Round two.', { exact: true })).toBeInViewport()
  await expect(jump(hearthside)).toBeHidden()

  // Unless you have scrolled.
  await hearthside.newThread()
  await hearthside.send('grow 90 ask')
  await expect(part(hearthside, 90)).toBeAttached()
  await beginsAtTop(hearthside)
  await log.hover()
  await page.mouse.wheel(0, 200)
  await expect.poll(() => placeOf(hearthside, 1)).toBeLessThan(-100)
  await page.waitForTimeout(300)
  const before = await top(hearthside)
  hearthside.goOn()
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeAttached()
  await page.waitForTimeout(300)
  expect(await top(hearthside)).toBe(before)
})

test('at the end of an answer that still grows you stay at its end', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('grow 90 more')
  await expect(part(hearthside, 90)).toBeAttached()
  await beginsAtTop(hearthside)
  await hearthside.transcript().hover()
  await page.mouse.wheel(0, 20_000)
  await expect(jump(hearthside)).toBeHidden()
  hearthside.goOn()
  await expect(part(hearthside, 110)).toBeInViewport()
  await expect(stop(hearthside)).toBeHidden()
  await expect(part(hearthside, 110)).toBeInViewport()

  // So does a chat that is opened while its answer grows.
  await hearthside.newThread()
  await hearthside.send('grow 90 more')
  await expect(part(hearthside, 90)).toBeAttached()
  await hearthside.newThread()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude grow 90 more/ })
    .first()
    .click()
  await expect(part(hearthside, 90)).toBeAttached()
  await jump(hearthside).click()
  hearthside.goOn()
  await expect(part(hearthside, 110)).toBeInViewport()
})

test('see how long a chat has been working, and when it finished', async ({ hearthside }) => {
  const log = hearthside.transcript()
  const status = hearthside.page.getByRole('status').filter({ hasText: 'Working…' })
  // As if what follows began then. The page looks at the clock twice a minute.
  await hearthside.send('forward -6')
  await expect(log).toContainText('It is later.')
  await hearthside.send('hold')
  await expect(status).toHaveText(/^Working… [56] min$/)
  await expect(status.locator('[aria-hidden]')).toHaveText(/^ ?[56] min$/)
  hearthside.goOn()
  await expect(log).toContainText('Done at last.')
  await expect(status).toBeHidden()
  await expect(log).not.toContainText(', after')

  await hearthside.newThread()
  await hearthside.send('forward 12')
  const finish = log.getByText(/^(\w+ )?\d\d:\d\d, after 12 min$/)
  await expect(finish).toBeInViewport()
  // To the app, a clock that jumps is a Mac that slept.
  await expect(log.getByText(/^The Mac slept from \d\d:\d\d to \d\d:\d\d\.$/)).toBeVisible()
  await hearthside.send('hold')
  await expect(status).toBeVisible()
  await expect(finish).toBeHidden()
  hearthside.goOn()

  // All rounds of a chat that is kept going are one piece of work.
  await hearthside.newThread()
  await hearthside.send('todo forward 12, say Nothing left., keep going')
  await expect(log.getByText(/^Kept going until/)).toBeVisible()
  await expect(finish).toBeVisible()

  // A short one says when it was only later.
  await hearthside.newThread()
  await hearthside.send('forward -90')
  await expect(log).toContainText('It is later.')
  await hearthside.send('forward 2')
  await expect(log.getByText('It is later.')).toHaveCount(2)
  await expect(log.locator('p').filter({ hasText: /^(\w+ )?\d\d:\d\d$/ })).toBeVisible()
})

test('what comes after a turn is below its finish, and a message long after it has its time', async ({
  hearthside,
}) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.send('limit 7200')
  await expect(hearthside.transcript().getByText(/^Plan limit reached/)).toBeVisible()
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const now = Date.now()
  db.prepare('UPDATE threads SET worked = ? WHERE worked IS NOT NULL').run(
    JSON.stringify({ from: now - 25 * 60_000, to: now }),
  )
  db.exec(
    `UPDATE items SET json = json_set(json, '$.at', (json ->> '$.at') - 3660000) WHERE seq < (SELECT max(seq) FROM items WHERE json LIKE '%limit 7200%')`,
  )
  db.close()
  await hearthside.launch()
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello' }).click()
  const log = hearthside.transcript()
  const [finish, card] = [log.getByText(/, after 25 min$/), log.getByText(/^Plan limit reached/)]
  await expect(finish).toBeVisible()
  const [above, below] = [await finish.boundingBox(), await card.boundingBox()]
  expect(above?.y).toBeLessThan(below?.y ?? 0)
  await expect(log.locator('time').last()).toHaveCSS('opacity', '1')
  await expect(log.locator('time').first()).toHaveCSS('opacity', '0')
})
