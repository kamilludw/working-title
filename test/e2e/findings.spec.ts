import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, type Hearthside, OPUS, test } from './harness.ts'

const lines = (count: number, change: (line: number) => string) =>
  `${Array.from({ length: count }, (_, index) => change(index + 1)).join('\n')}\n`
const cart = (changed: ReadonlyArray<number>) =>
  lines(200, (n) => (changed.includes(n) ? `  export const total${n} = 0` : `  export const price${n} = ${n}`))
const block = (findings: unknown) => `\`\`\`findings\n${JSON.stringify(findings)}\n\`\`\``
const FINDINGS = [
  // Two lines off, without its indentation.
  {
    file: 'src/cart.ts',
    line: 152,
    code: 'export const total150 = 0',
    summary: 'The total is always 0',
    failure_scenario: 'Every order is free.',
  },
  {
    file: 'src/cart.ts',
    line: 20,
    code: 'export const total20 = 0',
    summary: 'No test for `total20`',
    failure_scenario: '',
  },
  {
    file: 'docs/prices.md',
    line: 3,
    code: 'Prices are in euros',
    summary: 'Out of date',
    failure_scenario: 'In cents.',
  },
]
/** As Claude's tool has them: without the line itself. */
const REPORT = FINDINGS.map(({ code: _, ...finding }) => finding)
const report = (findings: unknown) => `report ${JSON.stringify(findings)}`
/** A chat with changes, and one with a review of them that said `text`. */
const review = async (hearthside: Hearthside, text: string) => {
  const { page } = hearthside
  hearthside.write('src/cart.ts', cart([]))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Cart')
  hearthside.write('src/cart.ts', cart([20, 150]))
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Review: hello there' })).toBeVisible()
  await hearthside.send(`say ${text}`)
}
const card = (page: Page) => page.getByRole('log').getByRole('region', { name: 'Findings' })
const shots = process.env.HEARTHSIDE_SHOTS

test('go through what a reviewer found at its lines, and hand over what is to be fixed', async ({ hearthside }) => {
  const { page } = hearthside
  await review(hearthside, `Nearly there.\n\n${block(FINDINGS)}`)
  await expect(card(page)).toContainText('3 findings')
  await expect(card(page).getByRole('listitem')).toHaveText([
    'cart.ts:152The total is always 0',
    'cart.ts:20No test for total20',
    'prices.md:3Out of date',
  ])
  await expect(hearthside.transcript()).toContainText('Nearly there.')
  // Only in what the test sent.
  await expect(hearthside.transcript().getByText('failure_scenario')).toHaveCount(1)

  await card(page).getByRole('button', { name: 'Go through them' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'hello there', exact: true })).toBeVisible()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const first = panel.getByRole('region', { name: 'Finding 1 of 3' })
  await expect(first).toContainText('Codex · 1 of 3')
  await expect(first).toContainText('Every order is free.')
  await expect(first).toBeInViewport()
  await expect(first.getByRole('button', { name: 'Fix' })).toBeFocused()
  // Below the line that it is about, not the one it named.
  const about = panel.getByText('export const total150 = 0')
  await expect(about).toBeInViewport()
  const [box, line] = [await first.boundingBox(), await about.boundingBox()]
  expect(Math.abs((box?.y ?? 0) - (line?.y ?? 0) - (line?.height ?? 0))).toBeLessThan(5)

  // On and back, without a decision.
  await page.keyboard.press('ArrowDown')
  await expect(panel.getByRole('region', { name: 'Finding 2 of 3' })).toBeInViewport()
  await expect(first).toHaveCount(0)
  await page.keyboard.press('ArrowUp')
  await expect(first.getByRole('button', { name: 'Fix' })).toBeFocused()

  await page.keyboard.press('Enter')
  const second = panel.getByRole('region', { name: 'Finding 2 of 3' })
  await expect(second.getByRole('button', { name: 'Fix' })).toBeFocused()
  await expect(second).toBeInViewport()
  await expect(panel).toContainText('1 comment')
  await page.keyboard.press('d')
  // Its file has no changes, so it is not in the list.
  const third = panel.getByRole('region', { name: 'Finding 3 of 3' })
  await expect(third).toContainText('docs/prices.md:3')
  await expect(third.getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(third).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Send to chat' })).toBeFocused()
  await page.keyboard.press('Enter')
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(
    [
      'Codex found these. Fix the ones you are sure of; say which you left, and why.',
      '- docs/prices.md:3',
      '  > Prices are in euros',
      '  Out of date',
      '  In cents.',
      '- src/cart.ts:150',
      '  >   export const total150 = 0',
      '  The total is always 0',
      '  Every order is free.',
      '',
      '',
    ].join('\n'),
  )
  await expect(message).toBeFocused()

  await hearthside.restart()
  await hearthside.sidebar().getByRole('button', { name: 'Review: hello there' }).first().click()
  await expect(card(hearthside.page)).toContainText('2 to fix, 1 dismissed')
  await expect(card(hearthside.page).getByRole('button', { name: 'Go through them' })).toHaveCount(0)
  // A click opens one again.
  await card(hearthside.page).getByRole('button', { name: 'cart.ts:20' }).click()
  const again = hearthside.page.getByRole('region', { name: 'Finding 2 of 3' })
  await expect(again).toContainText('Codex · 2 of 3 · dismissed')
  await expect(again.getByRole('button', { name: 'Fix' })).toBeFocused()
  await hearthside.page.keyboard.press('Escape')
  await expect(again).toHaveCount(0)
})

test('what was asked for and isn’t there is a finding in the user’s words', async ({ hearthside }) => {
  const { page } = hearthside
  const missing = { summary: 'Only JSON is exported', asked: 'also as CSV', done: 'no' }
  await review(hearthside, block([missing, { ...FINDINGS[1], asked: 'test each total', done: 'partly' }]))
  const rows = card(page).getByRole('listitem')
  await expect(rows).toHaveText([
    'not done“also as CSV”:Only JSON is exported',
    'partly“test each total”:No test for total20',
  ])
  if (shots)
    for (const width of [1440, 1100, 640])
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.setViewportSize({ width, height: 800 })
        await page.screenshot({ path: join(shots, `asked-${width}-${colorScheme}.png`) })
      }
  await page.setViewportSize({ width: 1440, height: 800 })
  await card(page).getByRole('button', { name: 'Go through them' }).click()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  // It is in no file, so its box is above the list.
  await expect(panel.getByRole('region', { name: 'Finding 1 of 2' })).toContainText(
    'not done: “also as CSV”Only JSON is exported',
  )
  if (shots) await page.screenshot({ path: join(shots, 'asked-box.png') })
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('region', { name: 'Finding 2 of 2' })).toContainText('partly: “test each total”')
  await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: /^1 comment|^2 comments/ }).click()
  await expect(panel.getByRole('button', { name: 'Delete comment on Your request' })).toBeVisible()
  if (shots) await page.screenshot({ path: join(shots, 'asked-comments.png') })
  await panel.getByRole('button', { name: 'Send to chat' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /and why\.\n- Not done: “also as CSV”\n {2}Only JSON is exported\n- src\/cart\.ts:20\n {2}> .*\n {2}Partly: “test each total”\n/,
  )
})

test('a finding leaves the keyboard where the user took it', async ({ hearthside }) => {
  const { page } = hearthside
  await review(hearthside, block(FINDINGS))
  await card(page).getByRole('button', { name: 'Go through them' }).click()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const box = panel.getByRole('region', { name: /^Finding \d of 3$/ })
  await expect(box.getByRole('button', { name: 'Fix' })).toBeFocused()

  // Back in the chat later, what is typed is a message.
  await hearthside.sidebar().getByRole('button', { name: 'Review: hello there' }).first().click()
  await expect(card(page)).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello there' }).first().click()
  await expect(box).toBeVisible()
  const message = page.getByLabel('Message', { exact: true })
  await page.keyboard.type('d')
  await expect(message).toHaveValue('d')
  // Its file goes to another part of the list meanwhile, and the box with it.
  await box.evaluate((it) => it.setAttribute('data-before', ''))
  hearthside.git('add', '.')
  await expect(panel.locator('[data-before]')).toHaveCount(0)
  await expect(box).toBeVisible()
  await page.keyboard.type('d')
  await expect(message).toHaveValue('dd')
  await expect(box).toContainText('1 of 3')
})

test('a finding stays at its line, whatever list its file is in', async ({ hearthside }) => {
  const { page } = hearthside
  await review(hearthside, block(FINDINGS))
  await card(page).getByRole('button', { name: 'Go through them' }).click()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  const box = panel.getByRole('region', { name: /^Finding \d of 3$/ })
  const inFile = panel.getByLabel('Diff of src/cart.ts').getByRole('region', { name: 'Finding 1 of 3' })
  await expect(inFile).toBeVisible()
  hearthside.git('add', '.')
  await expect(panel.getByRole('button', { name: 'Unstage src/cart.ts' })).toBeAttached()
  await expect(inFile).toBeVisible()

  // Out of sight with its file, never below the list as if it were outside of it.
  await panel.getByRole('button', { name: /cart\.ts/, expanded: true }).click()
  await expect(panel.getByLabel('Diff of src/cart.ts')).toHaveCount(0)
  await expect(box).toHaveCount(0)
  await panel.getByRole('button', { name: /cart\.ts/, expanded: false }).click()
  await expect(inFile).toBeVisible()
  const list = (name: string) => panel.getByRole('button', { name, exact: true })
  await list('History').click()
  await expect(panel.getByText('Cart', { exact: true }).first()).toBeVisible()
  await expect(box).toHaveCount(0)
  await expect(list('History')).toHaveAttribute('aria-pressed', 'true')
  await list('Uncommitted').click()
  await inFile.getByRole('button', { name: 'Fix' }).click()
  await page.keyboard.press('Escape')
  await panel.getByRole('button', { name: 'Send to chat' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/- src\/cart\.ts:150\n/)
})

test('fix all findings, and one whose comment is deleted is open again', async ({ hearthside }) => {
  const { page } = hearthside
  await review(hearthside, block(FINDINGS))
  await card(page).getByRole('button', { name: 'cart.ts:152' }).click()
  const panel = page.getByRole('complementary', { name: 'Changes' })
  await expect(panel.getByRole('region', { name: 'Finding 1 of 3' }).getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(panel.getByRole('region', { name: 'Finding 2 of 3' })).toBeVisible()
  await page.keyboard.press('Escape')
  const open = () => hearthside.sidebar().getByRole('button', { name: 'Review: hello there' }).first().click()
  await open()
  await expect(card(page)).toContainText('1 to fix, 2 open')
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello there' }).first().click()
  await panel.getByRole('button', { name: '1 comment' }).last().click()
  await panel.getByRole('button', { name: 'Delete comment on cart.ts:150' }).click()
  await open()
  await expect(card(page)).toContainText('3 findings')
  await card(page).getByRole('button', { name: 'Fix all' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'hello there', exact: true })).toBeVisible()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(/^Codex found these\.[\s\S]*prices\.md:3[\s\S]*cart\.ts:20[\s\S]*cart\.ts:152/)
  await expect(message).toBeFocused()
  await open()
  await expect(card(page)).toContainText('3 to fix')
})

test('a block of findings is a card only when it can be read', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send(`say Good.\n\n${block([])}`)
  await expect(card(page)).toHaveText('No findings')
  await hearthside.send('say So so.\n\n```findings\n[{"file": \n```')
  await expect(hearthside.transcript().locator('pre').last()).toContainText('[{"file":')
  await expect(card(page)).toHaveCount(1)
  // What an agent writes there is shown as it is, and leads nowhere.
  const odd = { file: '../../etc/<b>passwd</b>', line: 9e15, summary: '<img src=x onerror=alert(1)> \u202e **bold**' }
  await hearthside.send(`say ${block([odd])}`)
  await expect(card(page).last()).toContainText('<img src=x onerror=alert(1)> \\u{202e} **bold**')
  await card(page).last().getByRole('button', { name: 'Go to it' }).click()
  const box = page.getByRole('region', { name: 'Finding 1 of 1' })
  await expect(box).toContainText('../../etc/<b>passwd</b>:9000000000000000')
  await expect(box.getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Send to chat' })).toBeFocused()

  // About a line that is gone, and with the file named from the disk.
  hearthside.write('README.md', '# Store\n')
  const gone = { file: join(hearthside.project, 'README.md'), line: 1, code: '# Shop', summary: 'Why another name?' }
  await hearthside.send(`say ${block([gone])}`)
  await expect(card(page)).toHaveCount(3)
  await card(page).last().getByRole('button', { name: 'Go to it' }).click()
  await expect(page.getByLabel('Diff of README.md').getByRole('region', { name: 'Finding 1 of 1' })).toBeVisible()
  await expect(box.getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/README\.md:1 \(removed\)\n {2}> # Shop\n/)
})

test('findings are a list where they are passed on, and a card for each model that is compared', async ({
  hearthside,
}) => {
  const { page } = hearthside
  const text = `Fine.\n\n${block(FINDINGS.slice(1, 2))}`
  await hearthside.newThread()
  await hearthside.send(`say ${text}`)
  await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  await page.getByRole('option').first().click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /Fine\.\n\n- `src\/cart\.ts:20`: No test for `total20`\n/,
  )

  await hearthside.newThread()
  await hearthside.compare(`say ${text}`)
  const side = hearthside.side(OPUS)
  await expect(side.getByRole('region', { name: 'Findings' })).toContainText('1 finding')
  await side.getByRole('button', { name: 'Go to it' }).click()
  await expect(page.getByRole('region', { name: 'Finding 1 of 1' })).toContainText('Claude · 1 of 1')

  await hearthside.newThread()
  await hearthside.compare(report(REPORT.slice(0, 2)))
  await expect(hearthside.side(OPUS).getByRole('region', { name: 'Findings' })).toContainText('2 findings')
})

test('Claude’s own review is a card in its chat, which then says what became of them', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/cart.ts', cart([]))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Cart')
  hearthside.write('src/cart.ts', cart([20, 150]))
  await hearthside.send(
    report([
      { ...REPORT[0], line: 150 },
      REPORT[1],
      { file: 'src/cart.ts', summary: 'Too long', failure_scenario: '' },
    ]),
  )
  await expect(card(page)).toContainText('3 findings')
  await expect(hearthside.transcript()).toContainText('That is all.')
  await hearthside.app.close()
  await hearthside.launch()
  await expect(card(hearthside.page)).toContainText('3 findings')

  // Lines came above it since.
  hearthside.write('src/cart.ts', `// One\n// Two\n// Three\n${cart([20, 150])}`)
  await card(hearthside.page).getByRole('button', { name: 'Go through them' }).click()
  const box = hearthside.page.getByRole('region', { name: /^Finding \d of 3$/ })
  await expect(box).toContainText('Claude · 1 of 3')
  await expect(box.getByRole('button', { name: 'Fix' })).toBeFocused()
  await hearthside.page.keyboard.press('Enter')
  await expect(box).toContainText('Claude · 2 of 3')
  await hearthside.page.keyboard.press('d')
  // Without a line it is below the list, not in the file.
  await expect(box).toContainText('Too long')
  await expect(hearthside.page.getByLabel('Diff of src/cart.ts').getByRole('region', { name: /^Finding/ })).toHaveCount(
    0,
  )
  await hearthside.page.keyboard.press('Escape')
  await expect(card(hearthside.page)).toContainText('1 to fix, 1 dismissed, 1 open')
  await hearthside.page.getByRole('button', { name: 'Send to chat' }).click()
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toHaveValue(/cart\.ts:153/)
  await hearthside.page.getByLabel('Message', { exact: true }).fill('')

  await hearthside.send(
    report([
      { ...REPORT[0], line: 150, outcome: 'fixed' },
      { ...REPORT[1], outcome: 'no_change_needed' },
      { file: 'src/cart.ts', summary: 'Too long', failure_scenario: '', outcome: 'skipped' },
    ]),
  )
  await expect(card(hearthside.page)).toHaveCount(1)
  await expect(card(hearthside.page)).toContainText('1 fixed, 1 needs no change, 1 open')
  await expect(card(hearthside.page).getByRole('button', { name: 'Go to it' })).toBeVisible()
})

test('what Claude says of its findings counts at once for the one that the user is at', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('src/cart.ts', cart([20, 150]))
  await hearthside.send(report(REPORT))
  await card(page).getByRole('button', { name: 'Go through them' }).click()
  const box = page.getByRole('region', { name: /^Finding \d of 3$/ })
  await expect(box.getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(box).toContainText('Claude · 2 of 3')
  await hearthside.send(
    report(REPORT.map((it, at) => ({ ...it, outcome: ['fixed', 'no_change_needed', 'skipped'][at] }))),
  )
  await expect(card(page)).toContainText('1 fixed, 1 needs no change, 1 open')
  await expect(box).toContainText('Claude · 2 of 3 · needs no change')
  await box.getByRole('button', { name: 'Fix' }).click()
  await expect(card(page)).toContainText('1 fixed, 1 to fix, 1 open')
})

test('findings look right', async ({ hearthside }) => {
  test.skip(shots === undefined, 'Only for looking at')
  const { page } = hearthside
  await review(hearthside, `Nearly there, but the total is wrong.\n\n${block(FINDINGS)}`)
  await expect(card(page)).toBeVisible()
  const window = await hearthside.app.browserWindow(page)
  const shoot = async (name: string) => {
    for (const width of [1440, 1100, 640]) {
      await window.evaluate((it, width) => it.setContentSize(width, 860), width)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.waitForTimeout(300)
        await page.screenshot({ path: join(shots as string, `${name}-${width}-${colorScheme}.png`) })
      }
    }
    await window.evaluate((it) => it.setContentSize(1440, 860))
  }
  await hearthside.panel('Changes')
  await shoot('card')
  await card(page).getByRole('button', { name: 'Go through them' }).click()
  await expect(page.getByRole('region', { name: 'Finding 1 of 3' })).toBeInViewport()
  await shoot('box')
  await page.keyboard.press('Enter')
  await page.keyboard.press('d')
  await expect(page.getByRole('region', { name: 'Finding 3 of 3' })).toBeInViewport()
  await shoot('outside')
  await page.keyboard.press('Escape')
  await hearthside.newThread()
  await hearthside.send(report(REPORT))
  await expect(card(page)).toBeVisible()
  await hearthside.send(
    report(REPORT.slice(0, 2).map((it, at) => ({ ...it, outcome: at === 0 ? 'fixed' : 'no_change_needed' }))),
  )
  await expect(card(page)).toContainText('1 fixed')
  await shoot('reported')
})
