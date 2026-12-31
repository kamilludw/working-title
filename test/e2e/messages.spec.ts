import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

/** The last one. Only replies can be passed on. */
const reply = (hearthside: Hearthside) =>
  hearthside
    .transcript()
    .locator('[data-item]')
    .filter({ has: hearthside.page.getByRole('button', { name: 'Pass on to another chat' }) })
    .last()
const say = async (hearthside: Hearthside, markdown: string, last: string) => {
  await hearthside.send(`say ${markdown}`)
  await expect(reply(hearthside)).toContainText(last)
}
const resize = (hearthside: Hearthside, width: number) =>
  hearthside.app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 760), width)
const box = async (locator: Locator) => {
  const found = await locator.boundingBox()
  if (!found) throw new Error('Not there')
  return found
}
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

test('a table with many columns scrolls instead of squeezing them, one with a few does not', async ({ hearthside }) => {
  await resize(hearthside, 1100)
  const table = (columns: number) => {
    const row = (cell: string) => `|${` ${cell} |`.repeat(columns)}`
    return [row('Name'), row('---'), row('It keeps what the user wrote until the message is sent')].join('\n')
  }
  const said = reply(hearthside)
  const many = said.getByRole('table').first()
  const few = said.getByRole('table').last()
  await say(hearthside, `${table(6)}\n\n${table(3)}\n\nThe end.`, 'The end.')
  expect(await isWide(many.locator('..'))).toBe(true)
  expect((await box(many.getByRole('row').last())).height).toBeLessThan(80)
  expect(await isWide(few.locator('..'))).toBe(false)
  expect(await isWide(hearthside.transcript().locator('..'))).toBe(false)
  // Few words take no more room for being in many columns.
  await say(hearthside, `|${' a |'.repeat(6)}\n|${' --- |'.repeat(6)}\n\nNo more.`, 'No more.')
  expect(await isWide(said.getByRole('table').locator('..'))).toBe(false)
})

test('a path in a table with many columns stays whole, in its own cell', async ({ hearthside }) => {
  await resize(hearthside, 1100)
  const path = 'src/renderer/files/useFollowUpsInThread.tsx'
  const why = 'It keeps what the user wrote until the message is sent, and then some more of it'
  await say(
    hearthside,
    `| # | File | Line | Severity | Fix | Tests |\n${'| --- '.repeat(6)}|\n| 1 | \`${path}\` | 12 | high | ${why} | ${why} |\n\nThe end.`,
    'The end.',
  )
  const link = reply(hearthside).getByRole('button', { name: path })
  const [inner, cell] = [await box(link), await box(link.locator('xpath=ancestor::td'))]
  expect(inner.x + inner.width).toBeLessThanOrEqual(cell.x + cell.width)
  expect(inner.height).toBeLessThan(30)
})

test('the items of a list with blank lines stand apart, those of another one do not', async ({ hearthside }) => {
  await say(
    hearthside,
    '1. **First** finding\n\n   Its reason\n\n2. Second finding\n\n- [ ] Open\n\n- [x] Closed\n\nBetween.\n\n- **Tight** `b.ts` one\n- Tight two\n  - Inner\n\nThe end.',
    'The end.',
  )
  const said = reply(hearthside)
  const gap = async (above: string, under: string) => {
    const one = await box(said.getByText(above))
    return (await box(said.getByText(under))).y - one.y - one.height
  }
  const items = said.getByRole('listitem')
  const between = async (at: number) => {
    const one = await box(items.nth(at))
    return (await box(items.nth(at + 1))).y - one.y - one.height
  }
  expect(await gap('First finding', 'Its reason')).toBeGreaterThan(4)
  expect(await between(0)).toBeGreaterThan(4)
  expect(await between(2)).toBeGreaterThan(4)
  expect(await between(4)).toBe(0)
  const tight = said.getByText('Tight two')
  expect(await gap('Tight two', 'Inner')).toBeLessThanOrEqual(0)
  // Its parts stay on one line.
  expect((await box(items.nth(4))).height).toBeLessThan(30)
  await expect(tight).toBeVisible()
})

test('Markdown in a block breaks its long lines, code does not', async ({ hearthside }) => {
  await resize(hearthside, 1100)
  const block = (language: string) => `\`\`\`${language}\n${'Words that go on. '.repeat(25)}\n\`\`\``
  await say(hearthside, `${['markdown', 'md', 'ts', 'text'].map(block).join('\n\n')}\n\nThe end.`, 'The end.')
  const blocks = reply(hearthside).locator('pre')
  const wide = [0, 1, 2, 3].map((at) => isWide(blocks.nth(at)))
  expect(await Promise.all(wide)).toEqual([false, false, true, true])
})

test('quotes, headings, task lists and rules can be told from the text around them', async ({ hearthside }) => {
  await say(
    hearthside,
    '# One\n\n## Two\n\nSaid here.\n\n> Said elsewhere.\n>\n> By others.\n\n- [x] Done\n- [ ] To do\n\n---\n\nThe end.',
    'The end.',
  )
  const said = reply(hearthside)
  const style = (locator: Locator, name: string) =>
    locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), name)
  const text = said.getByText('Said here.')
  expect(await style(said.getByText('Said elsewhere.'), 'color')).not.toBe(await style(text, 'color'))
  await expect(said.locator('blockquote')).toHaveCSS('border-left-width', '2px')
  const [one, two, normal] = await Promise.all(
    [said.getByRole('heading', { name: 'One' }), said.getByRole('heading', { name: 'Two' }), text].map(async (it) =>
      Number.parseFloat(await style(it, 'font-size')),
    ),
  )
  expect(one).toBeGreaterThan(two ?? 0)
  expect(two).toBeGreaterThan(normal ?? 0)
  await expect(said.getByRole('listitem').filter({ hasText: 'To do' })).toHaveCSS('list-style-type', 'none')
  expect(await style(said.getByRole('separator'), 'border-top-color')).not.toBe(await style(text, 'color'))
})

test('the button of a code block covers none of its code', async ({ hearthside }) => {
  await resize(hearthside, 1100)
  await say(hearthside, `\`\`\`ts\nconst first = '${'long '.repeat(40)}'\n\`\`\`\n\nThe end.`, 'The end.')
  const said = reply(hearthside)
  const [code, button] = await Promise.all([
    box(said.locator('pre')),
    box(said.getByRole('button', { name: 'Copy code' })),
  ])
  expect(code.x + code.width).toBeLessThanOrEqual(button.x)
  expect(button.y).toBeLessThan(code.y + 10)
})

test('Markdown with code in it is one block, and copied as a whole', async ({ hearthside }) => {
  const text = '## Test\n\n```sh\npnpm test\n```\n\nAll of it.'
  await say(hearthside, `Here:\n\n\`\`\`markdown\n${text}\n\`\`\`\n\nThe end.`, 'The end.')
  await expect(reply(hearthside).locator('pre')).toHaveCount(1)
  await reply(hearthside).getByRole('button', { name: 'Copy code' }).click()
  await expect.poll(() => hearthside.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(text)
})

test('a long message of yours is folded, and its code keeps its form', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const lines = Array.from({ length: 160 }, (_, at) => `line ${at + 1} of the log`)
  await resize(hearthside, 1100)
  await hearthside.send(`slow make test failed:\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\nWhy?`)
  await expect(reply(hearthside)).toContainText('Done at last.')
  const own = log.locator('[data-item]').first()
  await expect(own.locator('pre')).toContainText('line 14 of the log')
  await expect(own).not.toContainText('line 20 of the log')
  await expect(own).not.toContainText('```')
  await expect(own).not.toContainText('Why?')

  // It stays where it is, though it was at the end.
  const start = own.getByText('slow make test failed:')
  await own.getByRole('button', { name: 'Show all' }).click()
  await expect(own).toContainText('Why?')
  await page.waitForTimeout(300)
  await expect(start).toBeInViewport()
  await own.getByRole('button', { name: 'Show less' }).click()
  await expect(own).not.toContainText('Why?')

  // Going through your messages leaves it folded, finding something in it doesn't.
  await hearthside.send('say short')
  await expect(reply(hearthside)).toContainText('short')
  await page.keyboard.press('Control+Meta+ArrowUp')
  await page.keyboard.press('Control+Meta+ArrowUp')
  await expect(start).toBeInViewport()
  await expect(own.getByRole('button', { name: 'Show all' })).toBeVisible()
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('line 150 of')
  await expect(page.getByRole('search')).toContainText('1 of 1')
  await expect(own.getByText('line 150 of the log')).toBeVisible()
  await expect(own.getByRole('button', { name: 'Show less' })).toBeAttached()
})

test('a long message of yours stays in sight when it is folded again above a long reply', async ({ hearthside }) => {
  await say(hearthside, Array.from({ length: 160 }, (_, at) => `Part ${at + 1}.`).join('\n\n'), 'Part 160.')
  const own = hearthside.transcript().locator('[data-item]').first()
  await own.getByRole('button', { name: 'Show all' }).click()
  await own.getByRole('button', { name: 'Show less' }).click()
  await expect(own).not.toContainText('Part 160.')
  await hearthside.page.waitForTimeout(300)
  await expect(own.getByRole('button', { name: 'Show all' })).toBeInViewport()
  await expect(own.getByText('Part 1.')).toBeInViewport()
})

test('answer what the agent asks while it goes on, or once it has finished', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await hearthside.newThread()
  await hearthside.send('ask aside')
  await expect(card.getByRole('radio', { name: 'SQLite' })).toBeVisible()
  // The card says all there is.
  await expect(page.getByText('Which database?')).toHaveCount(1)
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await expect(button('Stop')).toBeVisible()
  await expect(button('Answer')).toBeDisabled()
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await card.getByRole('checkbox', { name: 'Docs' }).check()
  await button('Answer').click()
  await expect(hearthside.transcript()).toContainText('Echo: Which database?')
  await expect(hearthside.transcript()).toContainText('API, Docs')
  await expect(card).toHaveCount(0)
  await expect(hearthside.sidebar()).not.toContainText('Needs you')

  await hearthside.send('ask aside one')
  await expect(button('Send')).toBeVisible()
  await card.getByRole('radio', { name: 'Postgres' }).check()
  await button('Answer').click()
  await expect(hearthside.transcript()).toContainText('Echo: Postgres')

  // A message of one's own is an answer too.
  await hearthside.send('ask aside one')
  await expect(card).toBeVisible()
  await hearthside.send('neither')
  await expect(hearthside.transcript()).toContainText('Echo: neither')
  await expect(card).toHaveCount(0)

  await hearthside.send('ask aside one')
  await button('Skip').click()
  await expect(hearthside.transcript()).toContainText('Echo: Decide that yourself.')
})

test('keep a question open while other things come up', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await hearthside.newThread()
  await hearthside.send('ask aside twice')
  // An answer now would stop the agent and take the request away with it.
  await expect(button('Allow once')).toBeVisible()
  await expect(page.getByText('Which database?')).toBeVisible()
  await expect(card).toHaveCount(0)
  await hearthside.send('later')
  await button('Allow once').click()
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await expect(card.getByText('Which parts first?')).toBeVisible()
  await expect(card.getByRole('radio', { name: 'SQLite' })).toBeChecked()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await button('Answer').click()
  await expect(hearthside.transcript()).toContainText('Echo: Which database?')
  await expect(card).toHaveCount(0)
  await expect(hearthside.transcript()).toContainText('Echo: later')
})

test('an answer that the agent has yet to read answers only what you saw', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await hearthside.newThread()
  await hearthside.send('ask aside later')
  await button('Allow once').click()
  await card.getByRole('textbox', { name: 'Which database?' }).fill('unread SQLite')
  await button('Answer').click()
  await expect(page.getByText('unread SQLite')).toBeVisible()
  hearthside.goOn()
  const isSecondOnly = async () => {
    await expect(card.getByText('Which parts first?')).toBeVisible()
    await expect(card.getByText('Which database?')).toHaveCount(0)
  }
  await isSecondOnly()
  await hearthside.newThread()
  await expect(card).toHaveCount(0)
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude.* ask aside later/ })
    .click()
  await isSecondOnly()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await expect(button('Answer')).toBeEnabled()
})

test('take back an answer that waits for the next turn, and give another one', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const slow = join(hearthside.home, 'slow')
  // Keeps the turn from beginning while its files are saved.
  hearthside.git('config', 'filter.slow.clean', `while [ -e '${slow}' ]; do sleep 0.1; done; cat`)
  hearthside.write('.gitattributes', '*.slow filter=slow\n')
  await hearthside.newThread()
  await hearthside.send('ask aside twice')
  await expect(button('Allow once')).toBeVisible()
  await hearthside.send('later')
  await button('Allow once').click()
  await expect(card.getByText('Which parts first?')).toBeVisible()
  await button('Stop').click()
  writeFileSync(slow, '')
  hearthside.write('a.slow', 'a')
  await button('Send queued').click()
  await expect(button('Stop')).toBeVisible()
  await card.getByRole('button', { name: 'Skip' }).click()
  await button('Delete queued').click()
  await expect(card.getByRole('button', { name: 'Skip' })).toBeEnabled()
  rmSync(slow)
  await expect(hearthside.transcript()).toContainText('Echo: later')
  await card.getByRole('button', { name: 'Skip' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: Decide that yourself.')
  await expect(card).toHaveCount(0)
})

test('a step that you open at the end of a chat stays under the pointer', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const latest = page.getByRole('button', { name: 'Jump to latest' })
  const line = (text: string) => log.locator('summary', { hasText: text })
  const opens = async (text: string) => {
    await expect(latest).toBeHidden()
    const { y } = await box(line(text))
    await line(text).click()
    await expect(line(text).locator('xpath=..')).toHaveAttribute('open', '')
    await page.waitForTimeout(300)
    expect((await box(line(text))).y).toBe(y)
  }
  await say(hearthside, Array.from({ length: 60 }, (_, at) => `Part ${at + 1}.`).join('\n\n'), 'Part 60.')
  await hearthside.send('work')
  await expect(line('make test')).toBeVisible()
  // A single line of output is hardly more than nothing.
  for (const text of ['make test', 'make lint', 'Changed src/price.ts', 'Ran 1 command, read 1 file']) {
    await opens(text)
    await line(text).click()
    await expect(line(text).locator('xpath=..')).not.toHaveAttribute('open')
  }
  await opens('Ran 1 command, read 1 file')
  await expect(latest).toBeVisible()
  await latest.click()
  await opens('Read src/price.ts')

  // What comes meanwhile doesn't move it either.
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await latest.click()
  await opens('2 of 3:')
  await latest.click()
  await hearthside.send('hold')
  await expect(log.getByText('Working…')).toBeInViewport()
  await opens('make lint')
  const { y } = await box(line('make lint'))
  hearthside.goOn()
  await expect(log).toContainText('Done at last.')
  expect((await box(line('make lint'))).y).toBe(y)
  await latest.click()

  // Closed again at the end, it goes on with the chat. The same with the keyboard.
  await hearthside.send('hold')
  await expect(log.getByText('Working…')).toBeInViewport()
  await line('Changed src/price.ts').press('Enter')
  await expect(latest).toBeVisible()
  await line('Changed src/price.ts').press('Enter')
  await expect(latest).toBeHidden()
  hearthside.goOn()
  await expect(log.getByText('Done at last.').last()).toBeInViewport()
})

test('formulas are drawn, and one that is broken shows its source', async ({ hearthside }) => {
  const { page } = hearthside
  await say(
    hearthside,
    `Let \\(x_i\\) be \`\\(y\\)\`.\n\n\\[\n\\sum_{i=1}^{n} x_i\n=\n1\n\\].\n\nSo \\(${'a \\implies '.repeat(40)}b\\).\n\nNot \\(\\frac{a\\).\n\nThe x end.`,
    'The x end.',
  )
  const said = reply(hearthside)
  await expect(said.locator('math')).toHaveCount(3)
  await expect(said.locator('math[display=block]')).toBeVisible()
  await expect(said.locator('code')).toHaveText(['\\(y\\)', '\\(\\frac{a\\)'])
  // Found where it is, though a formula is there twice: drawn, and as its source.
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('x end')
  const found = () => page.evaluate(() => [...(CSS.highlights.get('find-now') ?? [])].map(String))
  await expect.poll(found).toEqual(['x end'])
  await page.keyboard.press('Meta+a')
  await page.keyboard.type('sum')
  await expect.poll(async () => (await found()).join()).toContain('∑')
})

test('a <br> in a table starts a new line', async ({ hearthside }) => {
  await say(hearthside, '| Pros |\n| --- |\n| • Fast<br>• Small |', 'Small')
  const cell = reply(hearthside).getByRole('cell')
  await expect(cell.locator('br')).toHaveCount(1)
  await expect(cell).not.toContainText('<br>')
})

test('the lines of a reply stay lines, and those of a file you look at do not', async ({ hearthside }) => {
  const { page } = hearthside
  await say(hearthside, 'Title: a\nRisk: low\n\n- one\n  more', 'Risk: low')
  await expect(reply(hearthside).locator('p br')).toHaveCount(1)
  await expect(reply(hearthside).locator('li br')).toHaveCount(0)
  hearthside.write('notes.md', 'Wrapped\nhere\n')
  await hearthside.panel('Files')
  const files = page.getByRole('complementary', { name: 'Files' })
  await files.getByText('notes.md').click()
  await files.getByRole('button', { name: 'Preview' }).click()
  await expect(files.locator('.prose p')).toHaveText('Wrapped here')
  await expect(files.locator('.prose br')).toHaveCount(0)
})

test('a step that you open stays under the pointer once the chat no longer fits', async ({ hearthside }) => {
  const { page } = hearthside
  const latest = page.getByRole('button', { name: 'Jump to latest' })
  const line = hearthside.transcript().locator('summary', { hasText: 'make lint' })
  await hearthside.send('work')
  await expect(line).toBeVisible()
  await line.click()
  await expect(line.locator('xpath=..')).toHaveAttribute('open', '')
  await page.waitForTimeout(300)
  await expect(latest).toBeHidden()
  const { y } = await box(line)
  // The same as more text, which the fake agent has no way to add here.
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1200, 480))
  await expect(latest).toBeVisible()
  expect((await box(line)).y).toBe(y)
  await latest.click()
  await expect(latest).toBeHidden()
  expect((await box(line)).y).toBeLessThan(y)
})

test('a thought is one line, until you open it or look for something in it', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const line = log.locator('summary', { hasText: /^(Thinking|Thought)/ })
  const parts = Array.from({ length: 60 }, (_, at) => `Reason ${at + 1}, and more.`)
  const height = async () => (await box(line)).height
  await hearthside.send(`think **Looking at \`shop.ts\`**\n\n${parts.join('\n\n')}\n\n${'The last one. '.repeat(40)}`)
  await expect(line).toContainText('ThinkingThe last one.')
  const before = await height()
  expect(before).toBeLessThan(40)
  hearthside.goOn()
  await expect(log).toContainText('Done at last.')
  await expect(line).toHaveText('ThoughtLooking at shop.ts')
  expect(await height()).toBe(before)
  const thought = log.getByText('Reason 30, and more.')
  await expect(thought).toHaveCount(0)
  await expect(log.locator('[data-item]').last()).toBeInViewport()

  await page.keyboard.press('Meta+f')
  await page.keyboard.type('Reason 30,')
  await expect(page.getByRole('search')).toContainText('2 of 2')
  await expect(thought).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(thought).toHaveCount(1)

  await hearthside.newThread()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude.* think/ })
    .click()
  await expect(line.locator('xpath=..')).toHaveAttribute('open', '')
})

test('a thought that you read stays in place once it joins the steps before it', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const parts = Array.from({ length: 60 }, (_, at) => `Reason ${at + 1}, and more.`)
  await hearthside.send(`rethink ${parts.join('\n\n')}`)
  await log.locator('summary', { hasText: 'Thinking' }).click()
  const line = log.getByText('Reason 30, and more.')
  await line.scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  const { y } = await box(line)
  hearthside.goOn()
  await expect(log).toContainText('Done at last.')
  await expect(log.getByText('ls 10', { exact: true })).toHaveCount(1)
  expect(Math.abs((await box(line)).y - y)).toBeLessThan(2)
})

test('a picture and a file:// address in a reply lead to their file, and any other says where it points', async ({
  hearthside,
}) => {
  const { page, project } = hearthside
  hearthside.write('out/login.png', 'x')
  hearthside.write('src/rates.ts', 'export {}\n')
  await say(
    hearthside,
    `![Login page](${project}/out/login.png), [the report](file://${project}/src/rates.ts:1), ![](https://a.example/b.png), [![build](https://a.example/c.svg)](https://a.example/ci), [settings](vscode://settings/x), [](/tmp/notes.txt) and ![dot](data:image/png;base64,AAAA).`,
    'and',
  )
  const said = reply(hearthside)
  await expect(said.locator('p')).toHaveText(
    '[image: Login page], the report, [image: https://a.example/b.png], [image: build], settings, /tmp/notes.txt and [image: dot].',
  )
  await expect(said.locator('p').getByRole('link')).toHaveCount(2)
  await expect(said.getByRole('link', { name: 'b.png' })).toHaveAttribute('title', 'https://a.example/b.png')
  await expect(said.getByRole('link', { name: 'build' })).toHaveAttribute('title', 'https://a.example/ci')
  await expect(said.getByTitle('vscode://settings/x')).toHaveText('settings')
  await expect(said.locator('img')).toHaveCount(0)
  await said.getByRole('button', { name: 'the report' }).click()
  const files = page.getByRole('complementary', { name: 'Files' })
  await expect(files.getByRole('tab', { name: 'rates.ts' })).toBeVisible()
  await said.getByRole('button', { name: 'Login page' }).click()
  await expect(files.getByRole('tab', { name: 'login.png' })).toBeVisible()

  hearthside.write('My notes/plan (2).md', '# Plan\n')
  await say(hearthside, `[the plan](${project}/My notes/plan (2).md:1)`, 'the plan')
  await reply(hearthside).getByRole('button', { name: 'the plan' }).click()
  await expect(files.getByRole('tab', { name: 'plan (2).md' })).toBeVisible()
})

test('a to-do list opens when what you look for is in it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('work')
  await expect(hearthside.transcript()).toContainText('running')
  // Until then the list is above the message box.
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  const plan = hearthside.transcript().getByLabel('Plan')
  await expect(plan).toContainText('2 of 3:')
  const find = async (words: string) => {
    await page.keyboard.press('Meta+f')
    await page.getByRole('textbox', { name: 'Find in chat' }).fill(words)
  }
  const marks = () => page.evaluate(() => CSS.highlights.get('find')?.size)
  // The app says it too, of the command.
  await find('failed')
  await expect(page.getByText('1 of 1', { exact: true })).toBeVisible()
  await expect.poll(marks).toBe(1)
  await find('Run the tests')
  await expect(page.getByText('1 of 1', { exact: true })).toBeVisible()
  await expect(plan.getByRole('listitem').getByText('Run the tests')).toBeVisible()
  // The line above the list says it too.
  await find('Fix the price')
  await expect(page.getByText('1 of 1', { exact: true })).toBeVisible()
  await expect.poll(marks).toBe(1)
})

test('the summary that Claude goes on with opens, also for what you look for in it', async ({ hearthside }) => {
  await hearthside.send('shorten this')
  const line = 'Claude summarised the conversation so far to free up space.'
  await expect(hearthside.transcript()).toContainText(line)
  await expect(hearthside.transcript()).toContainText('Shortened.')
  await expect(hearthside.transcript()).not.toContainText('SQLite')
  await hearthside.transcript().getByText(line).click()
  await expect(hearthside.transcript()).toContainText('Claude also keeps the last messages before this, word for word.')
  await expect(hearthside.transcript()).toContainText('Move the invoices to SQLite')
  await hearthside.restart()
  const { page } = hearthside
  await expect(hearthside.transcript()).toContainText(line)
  await expect(hearthside.transcript()).not.toContainText('SQLite')
  await page.keyboard.press('Meta+f')
  await page.getByRole('textbox', { name: 'Find in chat' }).fill('sqlite')
  await expect(page.getByText('1 of 1', { exact: true })).toBeVisible()
  await expect(hearthside.transcript().getByText('Move the invoices to SQLite')).toBeVisible()
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('find')?.size)).toBe(1)
})

test('find counts the words of a link, not its address, and marks each of them', async ({ hearthside }) => {
  const { page } = hearthside
  await say(
    hearthside,
    'I changed [zebra.ts](/w/zebra.ts:3), and\n\n![a zebra](https://a.example/zebra.png)\n\nThe rest of zebra.ts stays.',
    'stays',
  )
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('zebra')
  // The first five are in your own message, as you typed it.
  const now = () =>
    page.evaluate(() => {
      const [range] = CSS.highlights.get('find-now') ?? []
      return range instanceof Range && Math.round(range.getBoundingClientRect().top)
    })
  const tops: Array<number | false> = []
  for (const at of [8, 7, 6]) {
    await expect(page.getByRole('search')).toContainText(`${at} of 8`)
    if (tops.length > 0) await expect.poll(now).not.toBe(tops.at(-1))
    tops.push(await now())
    await page.keyboard.press('Enter')
  }
  await expect.poll(() => page.evaluate(() => CSS.highlights.get('find')?.size)).toBe(5)
})

/** Whether the marked match is in sight, also in the box that it scrolls in. */
const seesMatch = (page: Page, text: string) =>
  page.evaluate((text) => {
    const [range] = CSS.highlights.get('find-now') ?? []
    if (!(range instanceof Range) || !range.startContainer.textContent?.includes(text)) return false
    const { bottom, top } = range.getBoundingClientRect()
    const boxes = ['pre', '[role="log"]'].map((box) => range.startContainer.parentElement?.closest(box))
    return [boxes[0], boxes[1]?.parentElement].every((box) => {
      const seen = box?.getBoundingClientRect()
      return !seen || (top >= seen.top && bottom <= seen.bottom)
    })
  }, text)

test('find brings each match into sight, also deep in a long output', async ({ hearthside }) => {
  const { page } = hearthside
  const lines = Array.from({ length: 2_000 }, (_, at) => ([200, 1_000, 1_900].includes(at) ? `ostrich ${at}` : `${at}`))
  await hearthside.send(`print ${lines.join('\n')}`)
  await expect(hearthside.transcript()).toContainText('It ran.')
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('ostrich')
  // The first three are in your own message.
  for (const at of [6, 5, 4]) {
    await expect(page.getByRole('search')).toContainText(`${at} of 6`)
    await expect.poll(() => seesMatch(page, 'ostrich')).toBe(true)
    await page.keyboard.press('Enter')
  }
})

test('a word near the end of a long message is in sight, from both searches', async ({ hearthside }) => {
  const { page } = hearthside
  const lines = Array.from({ length: 200 }, (_, at) => (at === 190 ? 'an ostrich' : `line ${at}`))
  await hearthside.send(`think ${lines.join('\n')}`)
  await expect(hearthside.transcript()).toContainText('Thinking')
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Done at last.')
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('ostrich')
  for (const at of [2, 1]) {
    await expect(page.getByRole('search')).toContainText(`${at} of 2`)
    await expect.poll(() => seesMatch(page, 'ostrich')).toBe(true)
    await page.keyboard.press('Enter')
  }
  await hearthside.newThread()
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('ostrich')
  const found = page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option')
  await expect(found).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect.poll(() => seesMatch(page, 'ostrich')).toBe(true)
})

/** What ⌘C gives of the page from one text to another. Not with the keys, which take the clipboard of whoever uses this computer. */
const copyOf = (page: Page, from: string, to: string) =>
  page.evaluate(
    ([from = '', to = '']) => {
      const log = document.querySelector('[role="log"]') ?? document.body
      const nodes = document.createTreeWalker(log, NodeFilter.SHOW_TEXT)
      const texts: Array<Text> = []
      while (nodes.nextNode()) texts.push(nodes.currentNode as Text)
      const [first, last] = [from, to].map((text) => texts.findLast(({ data }) => data.includes(text)))
      if (!first || !last) throw new Error('Not there')
      document
        .getSelection()
        ?.setBaseAndExtent(first, first.data.indexOf(from), last, last.data.indexOf(to) + to.length)
      const clipboardData = new DataTransfer()
      log.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
      return { html: clipboardData.getData('text/html'), text: clipboardData.getData('text/plain') }
    },
    [from, to],
  )

test('what you copy has its form, but nothing of how the app looks', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/rates.ts', '')
  await say(
    hearthside,
    [
      'First **bold** and [site](https://a.example/x), see `src/rates.ts` and \\(x_i\\).',
      '3. three\n4. four\n5. five\n6. six',
      '- [x] done\n- [ ] open',
      '```ts\nconst a = 1\nconst b = 777 < 3\nconst c = 3\n```',
      '```diff\n same\n-old\n+new\n```',
      '| Name | Size |\n|---|---|\n| ant | 1 |\n| bee |  |\n| cat | c3 |',
      'The last.',
    ].join('\n\n'),
    'The last.',
  )
  const said = reply(hearthside)
  await expect(said.locator('math')).toBeVisible()
  await expect(said.locator('.tok-keyword')).toHaveCount(3)
  const { html, text } = await copyOf(page, 'First', 'The last.')
  expect(html).not.toMatch(/ style=| class=|<button|<svg|<span/)
  expect(html).toContain(
    '<p>First <strong>bold</strong> and <a href="https://a.example/x">site</a>, see <code>src/rates.ts</code> and x_i.</p>',
  )
  expect(html).toContain('<pre><code>const a = 1\nconst b = 777 &lt; 3\nconst c = 3</code></pre>')
  expect(html.replace(/>\s+</g, '><')).toContain('<li>\u2611 done</li><li>\u2610 open</li>')
  // As typed, not the italic letter that a formula shows.
  expect(text).toMatch(/^First bold and site, see src\/rates\.ts and\s+x\s+i\s*\./)
  expect(text).toContain('const a = 1\nconst b = 777 < 3\n')

  const htmlOf = async (from: string, to: string) => (await copyOf(page, from, to)).html.replace(/>\s+</g, '><')
  expect(await htmlOf('four', 'five')).toBe('<ol start="4"><li>four</li><li>five</li></ol>')
  expect(await htmlOf('our', 'our')).toBe('our')
  expect(await htmlOf('old', '+new')).toBe('<pre>old\n+new\n</pre>')
  expect(await htmlOf('ant', 'bee')).toBe(
    '<table><tbody><tr><td>ant</td><td>1</td></tr><tr><td>bee</td></tr></tbody></table>',
  )
  expect(await htmlOf('bee', 'c3')).toBe(
    '<table><tbody><tr><td>bee</td><td></td></tr><tr><td>cat</td><td>c3</td></tr></tbody></table>',
  )
  expect(await htmlOf('777', 'const')).toBe('<pre><code>777 &lt; 3\nconst</code></pre>')
  expect(await htmlOf('777', '777')).toBe('777')
  expect(await htmlOf('bol', 'bol')).toBe('<strong>bol</strong>')

  await hearthside.send('one\ntwo\nthree')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  const own = await copyOf(page, 'The last.', 'Echo: one')
  expect(own.html).toContain('one<br>two<br>three')
  expect(own.text).toContain('one\ntwo\nthree')
  expect(own.text).not.toMatch(/\d\d:\d\d/)
})

test('a step says what its command is for, and find marks that and the output', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('print 1\nThe report\n3')
  const log = hearthside.transcript()
  await expect(log).toContainText('It ran.')
  const step = log.locator('summary', { hasText: 'Make the report' })
  await expect(step).not.toContainText('make -s all')
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('report')
  const now = () =>
    page.evaluate(() => {
      const [range] = CSS.highlights.get('find-now') ?? []
      return range instanceof Range && range.startContainer.parentElement?.closest('pre, summary')?.localName
    })
  await expect(page.getByRole('search')).toContainText('3 of 3')
  await expect.poll(now).toBe('pre')
  await expect(log.getByText('$ make -s all')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('search')).toContainText('2 of 3')
  await expect.poll(now).toBe('summary')
})

test('a command that runs for a while shows the newest line that it printed', async ({ hearthside }) => {
  const log = hearthside.transcript()
  await hearthside.send('test-run')
  const step = log.locator('summary', { hasText: 'pnpm test' })
  await expect(step).toHaveText('pnpm testrunning')
  await expect(step).toHaveText('pnpm test\u2713 cart.test.tsrunning')
  hearthside.goOn()
  await expect(step).toHaveText('pnpm test\u2713 rates.test.tsrunning')
  await step.click()
  await expect(log.locator('pre')).toHaveText('$ pnpm test\n\u2713 cart.test.ts\n\u2713 rates.test.ts\n\n')
  hearthside.goOn()
  await expect(step).toHaveText('pnpm test')
  await expect(log.locator('pre')).toHaveText('$ pnpm test\nPassed')
})

test('one click tells Codex how the command ended that it left running', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const goOn = log.getByRole('button', { name: 'Go on', exact: true })
  const leave = async () => {
    await hearthside.send('test-run left')
    await expect(log.getByText('I report back.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    hearthside.goOn()
    await expect.poll(() => existsSync(join(hearthside.home, 'go-on'))).toBe(false)
    hearthside.goOn()
    await expect.poll(() => existsSync(join(hearthside.home, 'go-on'))).toBe(false)
  }
  // Claude hears of it itself.
  await leave()
  await log.locator('summary', { hasText: 'pnpm test' }).click()
  await expect(log.locator('pre')).toContainText('Passed')
  await expect(goOn).toBeHidden()

  await hearthside.newThread()
  await page.getByRole('button', { name: 'Model:' }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).click()
  await page.getByRole('menuitemradio').first().click()
  await leave()
  await expect(log.getByText('Done: pnpm test')).toBeVisible()
  await expect(goOn).toBeInViewport()
  await goOn.click()
  await expect(goOn).toBeHidden()
  const line = log.getByText('Told the agent how its command ended')
  await expect(line).toBeVisible()
  await expect(log).toContainText(/It ended well\. The end of its output[\s\S]*Passed[\s\S]*Go on with what you were/)
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
})

test('answer the question at the end with one of its replies, or say that there is nothing to answer', async ({
  hearthside,
}) => {
  // Another one after a restart.
  const page = () => hearthside.page
  const replies = () => page().getByRole('region', { name: 'Replies' })
  const button = (name: string) => page().getByRole('button', { name, exact: true })
  const box = () => page().getByLabel('Message', { exact: true })
  const ask = 'say Shall I open it?\n<replies>Yes, open it | No, leave it</replies>'
  await hearthside.newThread()
  // Nothing may ever have shown it, however briefly.
  await page().evaluate(() => {
    const all = window as unknown as { seen: boolean }
    all.seen = false
    new MutationObserver(() => {
      const text = document.querySelector('[role="log"]')?.textContent ?? ''
      // Twice in what the test itself sent.
      if (text.split('replies>').length > 3) all.seen = true
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await hearthside.send(ask)
  await expect(replies().getByRole('button')).toHaveText(['', 'Yes, open it', 'No, leave it'])
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await box().fill('a draft')
  await box().press('Shift+Tab')
  await expect(button('No, leave it')).toBeFocused()
  await button('Yes, open it').click()
  await expect(hearthside.transcript()).toContainText('Echo: Yes, open it')
  await expect(replies()).toHaveCount(0)
  await expect(hearthside.sidebar()).not.toContainText('Needs you')
  await expect(box()).toHaveValue('a draft')
  await expect(box()).toBeFocused()
  expect(await page().evaluate(() => (window as unknown as { seen: boolean }).seen)).toBe(false)

  // Seen is not answered, nor after a restart.
  await hearthside.send(ask)
  await expect(replies()).toBeVisible()
  await hearthside.newThread()
  await expect(replies()).toHaveCount(0)
  await hearthside.restart()
  await hearthside.newThread()
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await page().keyboard.press('Meta+Shift+a')
  await expect(replies()).toBeFocused()
  await button('Nothing to answer').click()
  await expect(replies()).toHaveCount(0)
  await expect(box()).toBeFocused()
  await expect(hearthside.sidebar()).not.toContainText('Needs you')

  await hearthside.send(ask)
  await expect(replies()).toBeVisible()
  await page().keyboard.press('Meta+Shift+d')
  const row = page().getByRole('region', { name: 'Needs you', exact: true }).getByRole('listitem')
  await expect(row).toContainText('Shall I open it?')
  await expect(row).not.toContainText('replies')
  await row.getByRole('button', { name: /shop/ }).click()

  await hearthside.send('say It ends with:\n\n```\n<replies>Yes | No</replies>\n```')
  await expect(hearthside.transcript().locator('pre').last()).toContainText('<replies>Yes | No</replies>')
  await expect(replies()).toHaveCount(0)
})

test('a question that keeps coming can be answered once for the whole chat', async ({ hearthside }) => {
  const { page } = hearthside
  const always = page.getByRole('button', { name: 'Yes, and don’t ask this again' })
  await hearthside.send('say Part 3 is done. Start part 4?\n<replies>Yes, go on | No, wait</replies>')
  await expect(page.getByRole('button', { name: 'Yes, go on' })).toBeVisible()
  await expect(always).toBeHidden()
  await hearthside.send('say Part 3 is done. Start part 4?\n<replies>Yes, go on | No, wait | always</replies>')
  await expect(page.getByRole('region', { name: 'Replies' }).getByRole('button')).toHaveText([
    '',
    'Yes, go on',
    'No, wait',
    'Yes, and don’t ask this again',
  ])
  const says =
    'Yes. From now on in this chat, don’t stop to ask this: “Start part 4?” Just go on. Still ask about anything else.'
  await expect(always).toHaveAttribute('title', `Sends “${says}”`)
  await always.click()
  await expect(hearthside.transcript()).toContainText(`Echo: ${says}`)
  await expect(always).toBeHidden()
})
