import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type ItemContent, ItemId, type ItemStatus } from '../../src/shared/domain.ts'
import { expect, type Hearthside, test } from './harness.ts'

const line = (hearthside: Hearthside, name: string | RegExp) =>
  hearthside.transcript().getByRole('button', { name, expanded: false })
const openLine = (hearthside: Hearthside, name: string | RegExp) =>
  hearthside.transcript().getByRole('button', { name, expanded: true })
const top = (hearthside: Hearthside) =>
  hearthside
    .transcript()
    .locator('xpath=..')
    .evaluate(({ scrollTop }) => scrollTop)
const WORK = 'Ran 3 commands, read 1 file, changed 1 file'

/** Work without a reply, that was stopped. */
const work = async (hearthside: Hearthside) => {
  await hearthside.send('work please')
  await expect(hearthside.transcript().getByText('make test')).toBeVisible()
  await hearthside.page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(hearthside.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
}

type Said = readonly [ItemContent, ItemStatus?]
/** Puts these in the only chat, a second apart, and starts the app again. */
const store = async (hearthside: Hearthside, items: ReadonlyArray<Said>) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const add = db.prepare('INSERT INTO items (threadId, id, json) SELECT id, ?, ? FROM threads')
  const from = Date.now() - items.length * 1_000
  db.exec('BEGIN')
  for (const [at, [content, status = 'completed']] of items.entries())
    add.run(`stored-${at}`, JSON.stringify({ id: `stored-${at}`, status, content, at: from + at * 1_000 }))
  db.exec('COMMIT')
  db.close()
  await hearthside.launch()
}
const asked = (text: string): Said => [{ _tag: 'UserMessage', text }]
const said = (text: string): Said => [{ _tag: 'AgentMessage', text }]
const failed = (command: string, output = ''): Said => [{ _tag: 'Command', command, output }, 'failed']

test('finished work folds to one line with your next message, unless something in it is open', async ({
  hearthside,
}) => {
  const log = hearthside.transcript()
  await work(hearthside)
  await expect(line(hearthside, WORK)).toHaveCount(0)
  await hearthside.send('hello')
  await expect(log).toContainText('Echo: hello')
  await expect(line(hearthside, WORK)).toBeVisible()
  await expect(log.getByText('make lint')).toBeHidden()

  // It opens in place.
  const before = await line(hearthside, WORK).boundingBox()
  await line(hearthside, WORK).click()
  await expect(log.getByText('make lint')).toBeVisible()
  expect((await openLine(hearthside, WORK).boundingBox())?.y).toBe(before?.y)
  await openLine(hearthside, WORK).click()
  await expect(log.getByText('make lint')).toBeHidden()

  await work(hearthside)
  await log.getByText('Ran 1 command, read 1 file').click()
  await hearthside.send('hello again')
  await expect(log).toContainText('Echo: hello again')
  await expect(openLine(hearthside, WORK)).toHaveCount(1)
  await expect(log.getByText('Read src/price.ts')).toBeVisible()
  await expect(line(hearthside, WORK)).toHaveCount(1)
})

test('find opens the line that a match is folded into, and you can close it', async ({ hearthside }) => {
  await work(hearthside)
  await hearthside.send('hello')
  await expect(line(hearthside, WORK)).toBeVisible()
  const { page } = hearthside
  await page.keyboard.press('Meta+f')
  await page.getByRole('textbox', { name: 'Find in chat' }).fill('hidden needle')
  await expect(page.getByRole('search')).toContainText('1 of 1')
  await expect(hearthside.transcript().getByText('the hidden needle')).toBeInViewport()
  const marked = () => page.evaluate(() => [...(CSS.highlights.get('find-now') ?? [])].map(String))
  await expect.poll(marked).toEqual(['hidden needle'])
  await openLine(hearthside, WORK).click()
  await expect(line(hearthside, WORK)).toBeVisible()
  await page.waitForTimeout(300)
  await expect(line(hearthside, WORK)).toBeVisible()
})

test('a queued message that goes doesn’t fold the work that you read', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send('hold 60')
  await expect(log.getByText('ls 60', { exact: true })).toBeVisible()
  await hearthside.send('say Second answer.')
  await log.hover()
  await page.mouse.wheel(0, -600)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible()
  await page.waitForTimeout(500)
  const before = await top(hearthside)
  hearthside.goOn()
  await expect(log.getByText('Second answer.', { exact: true })).toBeAttached()
  await page.waitForTimeout(300)
  await expect(line(hearthside, 'Ran 60 commands')).toHaveCount(0)
  expect(await top(hearthside)).toBe(before)

  // It folds with the next one that you send.
  await hearthside.send('hello')
  await expect(line(hearthside, 'Ran 60 commands')).toBeAttached()
})

test('a queued message that goes leaves a line open that you opened', async ({ hearthside }) => {
  await store(hearthside, [
    asked('Long one'),
    ...Array.from({ length: 60 }, (_, n) => failed(`make ${n}`)),
    said('That was it.'),
  ])
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send('hold')
  const folded = line(hearthside, 'Ran 60 commands')
  await expect(folded).toBeVisible()
  await hearthside.send('say Second answer.')
  await folded.click()
  await log.hover()
  await page.mouse.wheel(0, -300)
  await expect(log.getByText('make 20', { exact: true })).toBeAttached()
  await page.waitForTimeout(500)
  const before = await top(hearthside)
  hearthside.goOn()
  await expect(log.getByText('Second answer.')).toBeAttached()
  await page.waitForTimeout(300)
  expect(await top(hearthside)).toBe(before)
  await expect(openLine(hearthside, 'Ran 60 commands')).toBeAttached()
})

test('your place in finished work is there again, in its open line', async ({ hearthside }) => {
  await store(hearthside, [
    asked('Long one'),
    ...Array.from({ length: 60 }, (_, n) => failed(`make ${n}`)),
    said('That was it.'),
    asked('Next'),
    said('x\n\n'.repeat(60)),
  ])
  const log = hearthside.transcript()
  const { page } = hearthside
  const open = (name: RegExp) => hearthside.sidebar().getByRole('button', { name }).first().click()
  await expect(line(hearthside, 'Ran 60 commands')).toBeAttached()
  await line(hearthside, 'Ran 60 commands').click()
  await log.getByText('make 30', { exact: true }).evaluate((element) => element.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(500)
  const placeOf = async () => (await log.getByText('make 30', { exact: true }).boundingBox())?.y
  const before = await placeOf()
  await hearthside.newThread()
  await open(/^Claude hello/)
  await expect(openLine(hearthside, 'Ran 60 commands')).toBeAttached()
  await expect.poll(placeOf).toBeCloseTo(before ?? 0, 0)
})

test('a line that you opened is still open when you come back, also as the top row', async ({ hearthside }) => {
  await store(hearthside, [
    asked('Long one'),
    ...Array.from({ length: 60 }, (_, n) => failed(`make ${n}`)),
    said('That was it.'),
    asked('Next'),
    said('x\n\n'.repeat(60)),
  ])
  const { page } = hearthside
  const come = () =>
    hearthside
      .sidebar()
      .getByRole('button', { name: /^Claude hello/ })
      .first()
      .click()
  const opened = openLine(hearthside, 'Ran 60 commands')
  await line(hearthside, 'Ran 60 commands').click()
  await opened.evaluate((element) => element.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(500)
  const before = (await opened.boundingBox())?.y
  await hearthside.newThread()
  await come()
  await expect(opened).toBeInViewport()
  await expect.poll(async () => (await opened.boundingBox())?.y).toBeCloseTo(before ?? 0, 0)

  // Folded again, it stays so.
  await opened.click()
  await hearthside.newThread()
  await come()
  await expect(line(hearthside, 'Ran 60 commands')).toBeInViewport()
})

test('an open line of a thousand rows only draws those near what is in sight', async ({ hearthside }) => {
  await store(hearthside, [
    asked('Long one'),
    ...Array.from({ length: 1_000 }, (_, n) => failed(`make ${n}`)),
    said('That was it.'),
    asked('Next'),
    said('Fine.'),
  ])
  const log = hearthside.transcript()
  const folded = line(hearthside, /^16 min · Ran 1000 commands$/)
  await folded.click()
  await expect(log.getByText('make 5', { exact: true })).toBeVisible()
  await hearthside.page.waitForTimeout(500)
  await expect(log.locator(':scope > [data-key]')).toHaveCount(1_007)
  expect(await log.locator('details').count()).toBeLessThan(150)
})

test('what others got stays in sight, is found by its address, and leaves the last reply in place', async ({
  hearthside,
}) => {
  const shop = 'https://github.com/acme/shop/issues'
  const comment = `${shop}/412#issuecomment-80893`
  const text = 'The export drops the last row.\n\nSee [here](https://evil.example).'
  await store(hearthside, [
    [{ _tag: 'UserMessage', text: 'File them' }],
    [{ _tag: 'Command', command: 'gh issue create -F a.md', output: '' }],
    [{ _tag: 'Sent', what: 'issue', on: 'shop#7', title: 'Export is slow', text: 'A minute.', url: `${shop}/7` }],
    [{ _tag: 'Command', command: 'gh issue create -F b.md', output: '' }],
    [{ _tag: 'Sent', what: 'issue', on: 'shop#8', title: 'No header', text: '', url: `${shop}/8` }],
    [{ _tag: 'AgentMessage', text: `First line.\n\n${'More.\n\n'.repeat(100)}Last line.` }],
    [{ _tag: 'Sent', what: 'comment', on: 'shop#412', text, url: comment }],
  ])
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec('UPDATE threads SET unread = 1')
  db.close()
  await hearthside.launch()
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello' }).click()
  await expect(log.getByText('First line.')).toBeInViewport()

  const step = (hasText: string) => log.locator('summary').filter({ hasText })
  await step('Wrote 2 issues').click()
  await step('Export is slow').click()
  await expect(log.getByText('A minute.')).toBeVisible()
  await expect(step('Ran 2 commands')).toBeVisible()

  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type(comment)
  await page.getByRole('option').filter({ hasText: 'hello' }).first().click()
  await expect(log.getByText('The export drops the last row.').last()).toBeInViewport()
  await expect(log.getByText('[here](https://evil.example)')).toBeVisible()
  await expect(log.getByRole('link', { name: comment })).toHaveAttribute('href', comment)
  await hearthside.app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => void Object.assign(globalThis, { opened: url })
  })
  await log.getByRole('button', { name: 'Open: Comment on shop#412' }).click()
  await expect.poll(() => hearthside.app.evaluate(() => (globalThis as { opened?: string }).opened)).toBe(comment)
})

test('what the changes name of finished work opens the line that it is folded in', async ({ hearthside }) => {
  const [path, step] = ['/Users/me/.zshrc', ItemId.make('stored-2')]
  await store(hearthside, [
    asked('Set it up'),
    failed('make a'),
    [{ _tag: 'FileChange', changes: [{ path, kind: 'update', diff: '+alias shop' }] }],
    [{ _tag: 'Did', deed: { _tag: 'Wrote', path }, step }],
    failed('make b'),
    said('Done.'),
    asked('Thanks'),
    said('Good.'),
  ])
  await hearthside.panel('Changes')
  const change = hearthside.transcript().getByText(`Changed ${path}`)
  await expect(line(hearthside, 'Ran 2 commands, changed 1 file')).toBeVisible()
  await expect(change).toBeHidden()
  await hearthside.page.getByRole('button', { name: '~/.zshrc', exact: true }).click()
  await expect(change).toBeInViewport()
})
