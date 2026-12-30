import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeGh, rawPullRequest } from '../fakeGh.ts'
import { expect, type Hearthside, test } from './harness.ts'

const ADDRESS = 'https://example.atlassian.net/browse/'

/** Runs a command from ⌘K. */
const command = async ({ page }: Hearthside, name: string) => {
  await page.keyboard.press('ControlOrMeta+K')
  await page.getByRole('combobox', { name: 'Commands and chats' }).fill(name)
  await page.getByRole('option', { name }).first().click()
}
const openProject = (hearthside: Hearthside) =>
  hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
/** What would open in the browser is only written down. */
const catchBrowser = ({ app }: Hearthside) =>
  app.evaluate(({ shell }) => {
    const opened: Array<string> = []
    Object.assign(globalThis, { opened })
    shell.openExternal = async (url) => void opened.push(url)
  })
const opened = ({ app }: Hearthside) =>
  app.evaluate(() => (globalThis as unknown as { opened: ReadonlyArray<string> }).opened)
const start = async (hearthside: Hearthside, line: string) => {
  const { page } = hearthside
  await page.keyboard.press('ControlOrMeta+Shift+N')
  const dialog = page.getByRole('dialog', { name: 'Start from a ticket' })
  await dialog.getByLabel('Tickets').fill(line)
  await dialog.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(dialog).toBeHidden()
}

/** What the last copy gave apps that take text formatted. */
const copiedHtml = (hearthside: Hearthside) =>
  hearthside.app.evaluate(() => (globalThis as { copiedHtml?: string | null }).copiedHtml)

test('keys of tickets are links once the project knows where they are', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'))
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  await catchBrowser(hearthside)
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toBeVisible()
  await start(hearthside, `${ADDRESS}ADPLAT-7`)
  const chip = hearthside.page.getByRole('main').getByRole('link', { name: 'ADPLAT-7', exact: true })
  await expect(hearthside.transcript()).toContainText('Echo:')
  await hearthside.send('see ADPLAT-8 or `ADPLAT-9`, not UTF-8')
  await expect(hearthside.transcript()).toContainText('Echo: see ADPLAT-8')
  await expect(chip).toBeHidden()
  await expect(hearthside.transcript().getByRole('link', { name: 'ADPLAT-8' })).toBeHidden()

  await openProject(hearthside)
  // It is there already, as it offers the address that was used.
  const field = hearthside.page.getByLabel('Ticket address')
  await field.fill('http://example.com/{{TICKET}}')
  await field.press('Enter')
  await expect(hearthside.page.getByRole('alert')).toContainText('https address')
  // Taking back what was refused isn't emptying an address.
  await field.fill('')
  await field.press('Tab')
  await expect(hearthside.page.getByRole('alert')).toBeHidden()
  await hearthside.page.getByRole('button', { name: `Use ${ADDRESS}{{TICKET}}` }).click()
  await expect(field).toHaveValue(`${ADDRESS}{{TICKET}}`)
  await expect(hearthside.page.getByRole('button', { name: 'Use https' })).toBeHidden()

  await hearthside.sidebar().getByText('ADPLAT-7').first().click()
  await expect(chip.first()).toBeVisible()
  await expect(hearthside.transcript().getByRole('link', { name: 'ADPLAT-8' })).toBeVisible()
  await expect(hearthside.transcript().getByRole('link', { name: 'ADPLAT-9' })).toBeHidden()
  await chip.first().click()
  await hearthside.transcript().getByRole('link', { name: 'ADPLAT-8' }).click()
  await command(hearthside, 'Open the ticket')
  await expect
    .poll(() => opened(hearthside))
    .toEqual([`${ADDRESS}ADPLAT-7`, `${ADDRESS}ADPLAT-8`, `${ADDRESS}ADPLAT-7`])
  await command(hearthside, 'Copy the ticket’s key')
  await expect.poll(() => hearthside.app.evaluate(({ clipboard }) => clipboard.readText())).toBe('ADPLAT-7')

  // Only now: making a worktree would fetch from it.
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  gitHub.set({ pullRequests: [rawPullRequest({ headRefName: 'ADPLAT-7' })] })
  await hearthside.panel('Pull request')
  const panel = hearthside.page.getByRole('complementary', { name: 'Pull request' })
  await expect(panel.getByRole('link', { name: 'ADPLAT-7' })).toHaveAttribute('href', `${ADDRESS}ADPLAT-7`)
  await hearthside.panel('Pull request')
  await hearthside.page.keyboard.press('ControlOrMeta+Shift+D')
  await expect(hearthside.page.getByRole('main').getByRole('link', { name: 'ADPLAT-7' })).toBeVisible()
})

test('a port for each worktree, for its terminals, setup and agent', async ({ hearthside }) => {
  const { page } = hearthside
  await openProject(hearthside)
  await hearthside.openRow('Setup')
  await page.getByLabel('Setup command').fill('echo "$PORT $HEARTHSIDE_PORT" > port.txt')
  await page.keyboard.press('Enter')
  await hearthside.openRow('Ports')
  await page.getByRole('switch', { name: '10 for each worktree, between 41000 and 48999' }).click()
  await expect(page.getByRole('switch', { name: '10 for each worktree' })).toBeChecked()
  for (const name of ['IT-1', 'IT-2']) {
    await start(hearthside, name)
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
    await expect(hearthside.transcript()).toContainText('Echo:')
  }
  await hearthside.send('port')
  await expect(hearthside.transcript()).toContainText(/On port 4\d\d\d0/)
  const said = await hearthside.transcript().innerText()
  const port = Number(/On port (\d+)/.exec(said)?.[1])

  await openProject(hearthside)
  const rows = page.getByRole('listitem').filter({ hasText: /:4\d\d\d0/ })
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'IT-2' })).toContainText(`:${port}`)

  await hearthside.sidebar().getByText('IT-2').first().click()
  await hearthside.panel('Terminal')
  const terminal = page.getByRole('region', { name: 'Terminal' })
  await terminal.getByRole('textbox').pressSequentially('cat port.txt; echo "at-$PORT"\n')
  await expect(terminal).toContainText(`${port} ${port}`)
  await expect(terminal).toContainText(`at-${port}`)

  // In the project's own folder nothing changes, and neither does it elsewhere without the switch.
  await openProject(hearthside)
  await expect(rows).toHaveCount(2)
  await page.getByRole('switch', { name: '10 for each worktree' }).click()
  await expect(rows).toHaveCount(0)
  await hearthside.sidebar().getByText('IT-2').first().click()
  await hearthside.send('port')
  await expect(hearthside.transcript()).toContainText('On port of its choice')
  await openProject(hearthside)
  await hearthside.openRow('Ports')
  await page.getByRole('switch', { name: '10 for each worktree' }).click()
  await expect(rows).toHaveCount(2)
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await hearthside.send('port')
  await expect(hearthside.transcript()).toContainText('On port of its choice')
})

test('what I did, by ticket, to copy', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'), {
    workedOn: {
      opened: [
        {
          number: 12,
          title: 'IT-3 Round prices',
          url: 'https://github.com/acme/shop/pull/12',
          headRefName: 'IT-3-prices',
        },
      ],
      merged: [],
      reviewed: [],
    },
  })
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  hearthside.git('config', 'user.email', 'test@example.com')
  hearthside.git('checkout', '-qb', 'IT-3-prices')
  const commit = (subject: string, ...options: ReadonlyArray<string>) => {
    writeFileSync(join(hearthside.project, 'price.txt'), subject)
    hearthside.git('add', '.')
    hearthside.git('-c', 'user.name=T', 'commit', '-qm', subject, ...options)
  }
  const now = new Date()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12)
  const then = `--date=@${Math.floor(yesterday.getTime() / 1000)} +0000`
  for (let n = 1; n <= 9; n++) commit(`Try ${n}`, then)
  commit('Look up rates', then)
  commit('Round to whole cents')
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await hearthside.send('Fix the till')
  await expect(hearthside.transcript()).toContainText('Echo: Fix the till')

  await openProject(hearthside)
  await hearthside.openRow('Tickets')
  await page.getByLabel('Ticket address').fill(`${ADDRESS}IT-3`)
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Ticket address')).toHaveValue(`${ADDRESS}{{TICKET}}`)
  const answers = join(hearthside.home, 'answers')
  gitHub.set({ waitsFor: answers, moreWorkedOn: { reviewed: 1 } })
  await command(hearthside, 'What I did')
  const sheet = page.getByRole('dialog', { name: 'What I did' })
  const shop = sheet.getByRole('region', { name: 'shop' })
  // What is copied now would lack the pull requests without saying so.
  await expect(sheet.getByRole('status')).toHaveText('Asking GitHub…')
  await expect(shop).toContainText('Round to whole cents')
  await expect(sheet.getByRole('button', { name: 'Copy' })).toBeDisabled()
  writeFileSync(answers, '')
  await expect(shop.getByRole('listitem').filter({ hasText: 'Round to whole cents' }).first()).toContainText('IT-3')
  await expect(shop).toContainText('Pull requestRound prices #12 opened')
  await expect(shop).toContainText('tokens')
  await expect(shop.getByRole('button', { name: 'Fix the till' })).toBeVisible()
  await expect(shop).not.toContainText('Look up rates')
  await sheet.getByRole('button', { name: 'Copy' }).click()
  await expect(sheet.getByRole('button', { name: 'Copied' })).toBeVisible()
  const copied = await hearthside.app.evaluate(({ clipboard }) => clipboard.readText())
  expect(copied).toContain(
    `**shop**\n- [IT-3](${ADDRESS}IT-3): Round to whole cents; Round prices ([#12](https://github.com/acme/shop/pull/12) opened)\n- Fix the till\n`,
  )

  const html = await copiedHtml(hearthside)
  expect(html).toContain(`<strong>shop</strong>`)
  expect(html).toContain(`<li><a href="${ADDRESS}IT-3">IT-3</a>: Round to whole cents;`)

  // Nor may a time sheet lack some without saying so.
  const missing = 'shop: GitHub has more pull requests than could be read. Some may be missing.'
  await expect(sheet).toContainText(missing)
  expect(copied).toContain(`\n\n${missing}\n`)

  gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  await page.keyboard.press('ArrowLeft')
  await expect(sheet).toContainText('Yesterday')
  await expect(shop).toContainText('Look up rates')
  await expect(sheet.getByRole('status')).toBeHidden()
  await expect(sheet.getByRole('button', { name: 'Copy' })).toBeEnabled()
  gitHub.set({ fail: null })
  await expect(shop).not.toContainText('Round to whole cents')

  // A quick way through many days asks only about the last.
  const asked = () => gitHub.calls().filter(({ input }) => input.includes('merged:')).length
  const before = asked()
  for (let press = 0; press < 5; press++) await page.keyboard.press('ArrowLeft')
  await expect(sheet).toContainText('Looking…')
  await expect(shop).toHaveCount(0)
  await expect(sheet).toContainText('Pull request')
  expect(asked()).toBe(before + 1)

  const dayOf = (at: Date) =>
    [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((it) => `${it}`.padStart(2, '0')).join('-')
  const field = sheet.getByLabel('Day', { exact: true })
  await field.fill(dayOf(yesterday))
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Yesterday')
  await expect(shop).toContainText('Look up rates')
  await field.press('ArrowLeft')
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Yesterday')
  await field.fill(dayOf(new Date(now.getTime() + 2 * 86_400_000)))
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Yesterday')
  // Escape closes the calendar only.
  await sheet.getByTitle('Choose a day').click()
  const isOpen = () => field.evaluate((it) => it.matches(':open'))
  await expect.poll(isOpen).toBe(true)
  await page.keyboard.press('Escape')
  await expect.poll(isOpen).toBe(false)
  await expect(sheet).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Today')
  await sheet.getByRole('button', { name: 'Since' }).click()
  await expect(shop).toContainText('Look up rates')
  await expect(shop).toContainText('Round to whole cents')
  // Only the list scrolls, not the title above it too.
  const shrink = () =>
    hearthside.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setMinimumSize(0, 0)
      BrowserWindow.getAllWindows()[0]?.setContentSize(1000, 240)
    })
  // macOS sometimes still goes by the old minimum the first time.
  await expect.poll(() => shrink().then(() => page.evaluate(() => window.innerHeight))).toBe(240)
  const hidden = (it: Element) => it.scrollHeight - it.clientHeight
  expect(await shop.locator('..').evaluate(hidden)).toBeGreaterThan(0)
  expect(await sheet.evaluate(hidden)).toBe(0)
  await shop.getByRole('button', { name: 'Fix the till' }).click()
  await expect(sheet).toBeHidden()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  expect(gitHub.changes()).toEqual([])
})

test('the sheet of what I did goes on past midnight', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.git('config', 'user.email', 'test@example.com')
  const commit = (subject: string) =>
    hearthside.git('-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', subject)
  commit('Before dinner')
  await page.clock.install()
  await page.reload()
  await command(hearthside, 'What I did')
  const sheet = page.getByRole('dialog', { name: 'What I did' })
  await expect(sheet).toContainText('Before dinner')
  commit('Late at night')
  await page.clock.fastForward('24:00:00')
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Yesterday')
  await expect(sheet).toContainText('Late at night')
  await page.keyboard.press('ArrowRight')
  await expect(sheet.getByTitle('Choose a day')).toHaveText('Today')
  await expect(sheet.getByRole('button', { name: 'The day after' })).toBeDisabled()
})

test('a link says where it goes, whatever its text says', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('say See [https://github.com/acme/shop](https://evil.example/login)')
  await expect(hearthside.transcript().getByRole('link', { name: 'https://github.com/acme/shop' })).toHaveAttribute(
    'title',
    'https://evil.example/login',
  )
  await page.keyboard.press('Meta+j')
  const screen = page.locator('.xterm-rows')
  await expect(screen).toContainText('shop')
  await page.keyboard.type("clear; printf '\\e]8;;https://evil.example/\\e\\\\https://github.com\\e]8;;\\e\\\\\\n'")
  await page.keyboard.press('Enter')
  const line = screen.locator('> div').first()
  await expect(line).toHaveText(/^https:\/\/github\.com\s*$/)
  const box = await line.boundingBox()
  if (!box) throw new Error('no output')
  await page.mouse.move(box.x + 40, box.y + 8, { steps: 3 })
  await expect(page.getByTitle('https://evil.example/', { exact: true })).toBeVisible()
  await page.mouse.move(box.x + 40, box.y + 60, { steps: 3 })
  await expect(page.getByTitle('https://evil.example/', { exact: true })).toHaveCount(0)
})

test('web and mail links open outside the app, and nothing else does', async ({ hearthside }) => {
  await catchBrowser(hearthside)
  await hearthside.send('[site](https://example.com/a) [mail](mailto:team@example.com?subject=Hi) me@example.com')
  const links = hearthside.transcript().getByRole('link')
  await expect(links).toHaveText(['site', 'mail', 'me@example.com'])
  for (const link of await links.all()) await link.click()
  await hearthside.page.evaluate(() => window.open('file:///etc/hosts'))
  await expect
    .poll(() => opened(hearthside))
    .toEqual(['https://example.com/a', 'mailto:team@example.com?subject=Hi', 'mailto:me@example.com'])
})

test('a copied answer is Markdown for editors, and formatted for other apps', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const address = page.getByLabel('Ticket address')
  await openProject(hearthside)
  await hearthside.openRow('Tickets')
  await address.fill(`${ADDRESS}{{TICKET}}`)
  await address.press('Enter')
  await hearthside.newThread()
  const answer = [
    '**Fixed** in [#412](https://example.com/pull/412), see SHOP-12 and [cart.ts](src/cart.ts:3).',
    '- [x] Tests pass',
    '',
    '| File | Lines |',
    '|---|---|',
    '| `cart.ts` | 3 |',
    '',
    '```md',
    '**For the PR**, SHOP-12',
    '```',
    '',
    '```ts',
    'const a = 1',
    '```',
  ].join('\n')
  await hearthside.send(`say ${answer}`)
  await expect(log.getByRole('cell', { name: 'cart.ts' }).last()).toBeVisible()
  const text = () => hearthside.app.evaluate(({ clipboard }) => clipboard.readText())
  await log.getByRole('button', { name: 'Copy text' }).last().click()
  await expect(log.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await text()).toBe(answer)
  const html = await copiedHtml(hearthside)
  expect(html).toContain(
    `<p><strong>Fixed</strong> in <a href="https://example.com/pull/412">#412</a>, see <a href="${ADDRESS}SHOP-12">SHOP-12</a> and cart.ts.</p>`,
  )
  expect(html).toContain('☑ Tests pass')
  expect(html).toContain('<table data-paste-markdown-skip="">')

  const reply = log.locator('[data-item]').last()
  await reply.getByRole('button', { name: 'Copy code' }).first().click()
  await expect.poll(text).toBe('**For the PR**, SHOP-12')
  expect(await copiedHtml(hearthside)).toBe('<meta charset="utf-8"><p><strong>For the PR</strong>, SHOP-12</p>')
  await reply.getByRole('button', { name: 'Copy code' }).last().click()
  await expect.poll(text).toBe('const a = 1')
  expect(await copiedHtml(hearthside)).toBeNull()
})
