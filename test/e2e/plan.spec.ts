import type { Locator } from '@playwright/test'
import { expect, test } from './harness.ts'

test('answer what the agent asks, also after a look elsewhere, or skip it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('ask me')
  const card = page.getByRole('form', { name: 'Questions' })
  const answer = card.getByRole('button', { name: 'Answer' })
  await expect(answer).toBeDisabled()
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await card.getByRole('checkbox', { name: 'Docs' }).check()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await expect(hearthside.sidebar()).toContainText('Needs you')
  await page.keyboard.press('Meta+n')
  await expect(card).toBeHidden()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /ask me/ })
    .first()
    .click()
  await expect(card.getByRole('checkbox', { name: 'API' })).toBeChecked()
  // Writing something counts as choosing it.
  await card.getByRole('textbox', { name: 'Which database?' }).fill('DuckDB')
  await expect(card.getByRole('radio', { name: 'SQLite' })).not.toBeChecked()
  await page.keyboard.press('Enter')
  const main = page.getByRole('main')
  await expect(main).toContainText('You said {"db":["DuckDB"],"parts":["API","Docs"]}')
  await expect(main.locator('dl')).toHaveText('Which database?DuckDBWhich parts first?API, Docs')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()

  await hearthside.send('ask again')
  await card.getByRole('button', { name: 'Skip' }).click()
  await expect(main).toContainText('You said "decline"')
  await expect(main.locator('dl').last()).toContainText('Skipped')
})

test('see what each option would look like', async ({ hearthside }) => {
  const chat = hearthside.transcript().locator('..')
  const isWide = () => chat.evaluate((it) => it.scrollWidth > it.clientWidth)
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 700))
  await hearthside.send('ask with previews')
  const card = hearthside.page.getByRole('form', { name: 'Questions' })
  const [beside, below] = [card.locator('pre').first(), card.locator('pre').last()]
  await expect(beside).toHaveText(/^\+-+\+\n\| list \| page \|/)
  await expect(below).toContainText('| page')
  await expect(below).toContainText('\\u{202e}')
  // A wide one scrolls by itself, and a long one doesn't push the buttons away.
  expect(await beside.evaluate((box) => box.scrollWidth > box.clientWidth)).toBe(true)
  expect(await below.evaluate((box) => box.scrollHeight > box.clientHeight && box.clientHeight < 400)).toBe(true)
  expect(await card.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(true)
  expect(await isWide()).toBe(false)
  await card.getByRole('radio', { name: 'Beside', exact: true }).check()
  await card.getByRole('button', { name: 'Answer' }).click()
  await expect(hearthside.page.getByRole('main')).toContainText('You said {"layout":["Beside"]}')
  await expect(chat.locator('dl')).toContainText('Which layout for')
  expect(await isWide()).toBe(false)
})

test('plan first, change the plan, then build it here or in a new chat', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const permissions = page.getByLabel('Permissions')
  await permissions.selectOption('Plan first')
  await expect(permissions).toHaveValue('plan')
  await message.press('Shift+Tab')
  await expect(permissions).toHaveValue('ask')
  await message.press('Shift+Tab')
  await expect(permissions).toHaveValue('plan')
  await hearthside.send('add search')
  const proposals = page.getByRole('region', { name: 'Proposed plan' })
  await expect(proposals).toContainText('add search')
  await hearthside.send('add fast search')
  await expect(proposals).toHaveCount(2)

  // It goes on like the chat with the plan, not like one made since.
  const model = page.getByRole('button', { name: 'Model:' })
  await hearthside.newThread()
  await model.click()
  await page.getByRole('menuitem', { name: 'Sol' }).hover()
  await page.getByRole('menuitemradio', { name: '6', exact: true }).click()
  await expect(model).toHaveText(/GPT-6-Sol/)
  await hearthside
    .sidebar()
    .getByRole('button', { name: /add search/ })
    .first()
    .click()
  await page.getByRole('button', { name: 'In a new chat' }).click()
  await expect(message).toHaveValue(/^Carry out this plan:\n\n## Plan\n1\. add fast search/)
  await expect(model).toHaveText(/Opus 5.6/)
  await expect(permissions).toHaveValue('ask')
  await hearthside
    .sidebar()
    .getByRole('button', { name: /add search/ })
    .first()
    .click()

  // Picking what it may do ends the planning, but the plan still waits.
  await expect(permissions.locator('option:checked')).toHaveText('Plan first, then Ask first')
  await permissions.selectOption('Edit files')
  await expect(permissions).toHaveValue('edit')
  await page.getByRole('button', { name: 'Build it' }).click()
  await expect(page.getByRole('main')).toContainText('cho: Go ahead with this plan.')
  await expect(permissions).toHaveValue('edit')
  await expect(page.getByRole('button', { name: 'Build it' })).toBeHidden()
})

test('a choice that was never sent does not answer a later question with the same id', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  await hearthside.send('ask me')
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await card.getByRole('checkbox', { name: 'API' }).check()
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(card).toBeHidden()
  // The next session counts from the start again.
  await hearthside.send('crash')
  await expect(page.getByRole('main')).toContainText('The fake agent crashed.')
  await hearthside.send('ask otherwise')
  await expect(card.getByRole('radio', { name: 'Redis' })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Answer' })).toBeDisabled()

  // Code looks like it, but the agent gets its own words back: its reply is Markdown and has them as code.
  await expect(card.locator('code', { hasText: /^AOF$/ })).toHaveCount(2)
  await card.getByRole('radio', { name: 'Redis with AOF' }).check()
  await card.getByRole('checkbox', { name: 'Redis with AOF' }).check()
  await card.getByRole('button', { name: 'Answer' }).click()
  await expect(hearthside.transcript().locator('.prose', { hasText: 'You said' }).locator('code')).toHaveCount(2)
  await expect(hearthside.transcript().locator('dl code')).toHaveText(['AOF', 'AOF'])
})

test('the icons of a reply stay beside it', async ({ hearthside }) => {
  const { page } = hearthside
  const inside = async (icon: Locator, part: Locator, room = 0) => {
    const [it, around] = await Promise.all([icon.boundingBox(), part.boundingBox()])
    if (!it || !around) throw new Error('Not there')
    expect(it.y + it.height).toBeLessThanOrEqual(around.y + around.height + 8)
    expect(it.x + it.width).toBeLessThanOrEqual(around.x + around.width - room)
  }
  const copyText = page.getByRole('button', { name: 'Copy text' })
  const passOn = page.getByRole('button', { name: 'Pass on to another chat' })
  await hearthside.send('hello')
  const reply = hearthside.transcript().locator('[data-key]', { hasText: 'Echo: hello' })
  await inside(passOn, reply)
  expect((await reply.boundingBox())?.height).toBeLessThan(24)

  await hearthside.send('say ```\nconst total = 1\n```')
  const own = await page.getByRole('button', { name: 'Copy code' }).boundingBox()
  const others = await copyText.last().boundingBox()
  expect((own?.x ?? 0) + (own?.width ?? 0)).toBeLessThanOrEqual(others?.x ?? 0)

  await page.getByLabel('Message', { exact: true }).press('Shift+Tab')
  await hearthside.send('add search')
  const proposal = page.getByRole('region', { name: 'Proposed plan' })
  await inside(proposal.getByRole('button', { name: 'Pass on to another chat' }), proposal, 12)
})

test('a message to others is read as text, and goes as the user made it', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('region', { name: 'Send this Slack message?' })
  const main = page.getByRole('main')
  const text = 'It is [green](https://evil.example) again.\n\n- Nothing to do for you'
  // The box would take ⏎ for a send.
  await hearthside.send(`post ${text}`)
  await expect(card).toContainText('channel_id: C042ABCDE')
  await expect(card).toContainText('thread_ts: 1735.4')
  await expect(card).toContainText('It is [green](https://evil.example) again.')
  await expect(card.getByRole('link')).toHaveCount(0)

  const box = card.getByRole('textbox', { name: 'Text to send' })
  await card.getByRole('button', { name: 'Change' }).click()
  await expect(box).toBeFocused()
  await expect(box).toHaveValue(text)
  await expect(card).toContainText('thread_ts: 1735.4')
  await expect(card.getByRole('button', { name: 'Allow once' })).toBeHidden()
  await box.fill(' ')
  await expect(card.getByRole('button', { name: 'Send this' })).toBeDisabled()
  await box.fill('It is green.')
  await page.keyboard.press('Meta+n')
  await expect(card).toBeHidden()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /post It is/ })
    .first()
    .click()
  await expect(box).toHaveValue('It is green.')
  // What is typed on coming back is for the agent, not for others. Here the card comes after the message box.
  await page.reload()
  await expect(box).toHaveValue('It is green.')
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeFocused()
  await card.getByRole('button', { name: 'Back to Claude’s' }).click()
  await expect(box).toBeHidden()
  await expect(card).toBeFocused()
  await card.getByRole('button', { name: 'Change' }).click()
  await expect(box).toHaveValue(text)
  await box.fill('It is green now.')
  await box.press('Meta+Enter')
  await expect(main).toContainText('You said {"_tag":"Rewritten","text":"It is green now."}')

  // Unchanged, it is a plain yes, and the next one doesn't begin with the last one's text.
  await hearthside.send('post Again')
  await card.getByRole('button', { name: 'Change' }).click()
  await expect(box).toHaveValue('Again')
  await card.getByRole('button', { name: 'Send this' }).click()
  await expect(main).toContainText('You said "accept"')
})
