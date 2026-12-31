import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from '@playwright/test'
import { expect, test } from './harness.ts'

const card = (page: Page) => page.getByRole('region', { name: 'Plan limit' })
const queue = (page: Page) => page.getByRole('list', { name: 'Queue' })

test('continue by itself after a limit', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  await expect(card(hearthside.page)).toContainText('Plan limit reached (5 hours). Resets')
  await expect(hearthside.sidebar()).toContainText('Plan limit reached')
  await hearthside.page.keyboard.press('Meta+Shift+d')
  const line = hearthside.page.locator('[data-open]').getByText(/^Plan limit reached \(5 hours\)\. Resets/)
  await expect(line).toHaveClass(/text-muted/)
  await hearthside.page.keyboard.press('Enter')
  await card(hearthside.page)
    .getByRole('button', { name: /^Continue at/ })
    .press('Enter')
  await expect(queue(hearthside.page)).toContainText('Go on where you stopped.')
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toBeFocused()
  await expect(card(hearthside.page).getByRole('button', { name: /^Continue at/ })).toBeHidden()

  await hearthside.restart()
  const { page } = hearthside
  await expect(hearthside.sidebar()).toContainText('Goes on at')
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude limit 3600/ })
    .click()
  await queue(page).getByRole('button', { name: 'Delete queued' }).click()
  await expect(queue(page)).toBeHidden()
  await expect(card(page).getByRole('button', { name: /^Continue at/ })).toBeVisible()

  // Over in a few seconds: a minute is added to what the agent says.
  await hearthside.send('limit -45')
  await card(page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.', {
    timeout: 40_000,
    ignoreCase: true,
  })
  await expect(card(page)).toBeHidden()
  await expect(queue(page)).toBeHidden()
})

test('go on by itself after a limit once that is switched on, and take it back with one click', async ({
  hearthside,
}) => {
  const settings = hearthside.page.getByRole('navigation', { name: 'Settings' })
  await hearthside.page.keyboard.press('Meta+,')
  await settings.getByRole('button', { name: 'General' }).click()
  const choice = hearthside.page.getByRole('group', { name: 'Go on after a plan limit' })
  await expect(choice.getByRole('radio', { name: 'Off' })).toBeChecked()
  await choice.getByText('Within 12 hours').click()
  await expect(choice.getByRole('radio', { name: 'Within 12 hours' })).toBeChecked()
  await settings.getByRole('button', { name: 'Back' }).click()
  await hearthside.send('limit 3600')
  await expect(card(hearthside.page)).toContainText(/Plan limit reached \(5 hours\)\. Goes on by itself at \d/)
  await expect(queue(hearthside.page)).toContainText('Go on where you stopped.')

  await hearthside.restart()
  const { page } = hearthside
  await expect(hearthside.sidebar()).toContainText('Goes on at')
  await page.keyboard.press('Meta+Shift+d')
  const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
  await expect(stopped).toContainText('Goes on by itself at')
  await stopped.getByRole('button', { name: 'Don’t go on: limit 3600' }).click()
  await expect(stopped.getByRole('button', { name: /^Continue at/ })).toBeVisible()
  await expect(stopped).toContainText('Resets')
  await expect(hearthside.sidebar()).not.toContainText('Goes on at')
})

test('go on days after a limit only with Always, and say so without it', async ({ hearthside }) => {
  const { page } = hearthside
  const choose = async (name: string) => {
    const settings = page.getByRole('navigation', { name: 'Settings' })
    await page.keyboard.press('Meta+,')
    await settings.getByRole('button', { name: 'General' }).click()
    const choice = page.getByRole('group', { name: 'Go on after a plan limit' })
    await choice.getByText(name).click()
    await expect(choice.getByRole('radio', { name })).toBeChecked()
    await settings.getByRole('button', { name: 'Back' }).click()
  }
  const tooFar = card(page).getByText('That is more than 12 hours away, so this chat waits for you.')
  await hearthside.send('limit 172800')
  await expect(card(page)).toContainText('Resets')
  await expect(tooFar).toBeHidden()
  await choose('Within 12 hours')
  await expect(tooFar).toBeVisible()

  // That was decided when the limit stopped it.
  const waits = card(page).getByText('This chat waits for you.', { exact: true })
  await choose('Always')
  await expect(waits).toBeVisible()
  await choose('Within 12 hours')
  await expect(tooFar).toBeVisible()
  await page.clock.install({ time: Date.now() + 40 * 3_600_000 })
  await page.reload()
  await expect(waits).toBeVisible()
  await card(page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(waits).toBeHidden()

  await choose('Always')
  await hearthside.newThread()
  await hearthside.send('limit 172800')
  await expect(queue(page)).toContainText('Go on where you stopped.')
  await expect(card(page)).toContainText('Goes on by itself at')
})

test('a chat that is kept going after a limit doesn’t say that it waits for you', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('limit 3600')
  await expect(card(page)).toContainText('Resets')
  await page.keyboard.press('Meta+,')
  const settings = page.getByRole('navigation', { name: 'Settings' })
  await settings.getByRole('button', { name: 'General' }).click()
  await page.getByRole('group', { name: 'Go on after a plan limit' }).getByText('Within 12 hours').click()
  await settings.getByRole('button', { name: 'Back' }).click()
  const waits = card(page).getByText('This chat waits for you.')
  await expect(waits).toBeVisible()
  await page.keyboard.press('Meta+k')
  await page.getByRole('combobox', { name: 'Commands and chats' }).fill('keep going')
  await page.keyboard.press('Enter')
  await expect(page.getByText(/^Goes on by /)).toBeVisible()
  await expect(waits).toBeHidden()
})

test('go on once a limit turns out to be over early', async ({ hearthside }) => {
  const stopped = () => hearthside.page.getByRole('main').getByRole('region', { name: 'Stopped' })
  const { page } = hearthside
  // To the minute, as all that one limit stopped go on together.
  const at = new Date(Date.now() + 40 * 3_600_000)
  const resetsAt = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  for (const nth of [1, 2, 3]) {
    if (nth > 1) await hearthside.newThread()
    await hearthside.send(`limit ${resetsAt} ${nth}`)
    await expect(card(page)).toContainText('Resets')
  }
  await card(page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(page)).toContainText('Go on where you stopped.')
  await page.keyboard.press('Meta+Shift+d')
  await expect(stopped().getByRole('button', { name: /^Continue 2 on Claude at/ })).toBeVisible()

  // What is read right after the stop may be old.
  const comeBack = () => hearthside.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  writeFileSync(join(hearthside.home, 'plan-reset'), '')
  await comeBack()
  await expect(page.getByRole('button', { name: 'Usage of Claude' })).toHaveAttribute('title', /5 hours: 0% used/)
  await expect(stopped().getByRole('button', { name: /^Continue 2 on Claude at/ })).toBeVisible()

  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("UPDATE items SET json = json_set(json, '$.at', (json ->> '$.at') - 120000)")
  db.close()
  await hearthside.launch()
  await hearthside.page.keyboard.press('Meta+Shift+d')
  await comeBack()
  await expect(stopped().getByRole('button', { name: 'Continue 2 on Claude', exact: true })).toBeVisible()
  // The one that had its message waiting goes on by itself.
  await expect(stopped().getByRole('listitem')).toHaveCount(2)
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude limit .* 2 / })
    .click()
  await expect(card(hearthside.page)).toContainText('It was reset at')
  await expect(card(hearthside.page).getByRole('button', { name: 'Continue', exact: true })).toBeVisible()
})

test('a used-up plan still looks like one after a restart', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  await expect(hearthside.sidebar()).toContainText('Plan limit reached')
  await hearthside.restart()
  await expect(hearthside.sidebar()).toContainText('Plan limit reached')
  await hearthside.page.keyboard.press('Meta+Shift+d')
  const line = hearthside.page.locator('[data-open]').getByText(/^Plan limit reached \(5 hours\)\. Resets/)
  await expect(line).toHaveClass(/text-muted/)
})

test('continue with another agent, which gets the message that was not answered', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('limit 3600')
  await expect(card(page).getByRole('button')).toHaveText([/^Continue at/, 'Continue with Codex'])
  await card(page).getByRole('button', { name: 'Continue with Codex' }).click()
  await expect(page.getByRole('button', { name: /^Model: GPT/ })).toBeVisible()
  await expect(hearthside.transcript().getByText('limit 3600')).toHaveCount(2)
})

test('offer another agent again once its limit is over', async ({ hearthside }) => {
  const { page } = hearthside
  await page.clock.install()
  await page.reload()
  await hearthside.send('nearly 100')
  await expect(hearthside.transcript()).toContainText('Nearly used up')
  await hearthside.send('limit 3600')
  await card(page).getByRole('button', { name: 'Continue with Codex' }).click()
  await expect(hearthside.transcript()).toContainText('Go on where you stopped.')
  await hearthside.send('limit 36000')
  await expect(card(page).getByRole('button')).toHaveText([/^Continue at/])
  await page.clock.fastForward('02:00:00')
  await expect(card(page).getByRole('button')).toHaveText([/^Continue at/, 'Continue with Claude'])
})

test('no limit looks used once it was reset', async ({ hearthside }) => {
  const { page } = hearthside
  await page.clock.install()
  await page.reload()
  const usage = page.getByRole('list', { name: 'Usage' }).getByRole('button', { name: 'Usage of Claude' })
  await expect(usage).toHaveText('80%')
  await expect(usage.getByRole('meter')).toHaveAccessibleName('5 hours')
  await page.clock.fastForward('02:00:00')
  await expect(usage).toHaveText('27%')
  await expect(usage.getByRole('meter')).toHaveAccessibleName('Week')
  await expect(usage).not.toHaveAttribute('title', /5 hours/)
  await usage.click()
  const limits = page.getByRole('list', { name: 'Usage of Personal' }).getByRole('listitem')
  await expect(limits).toHaveText([/^5 hoursreset /, /^Week27%resets /, /^Week · Fable95%$/])
  await expect(limits.first().getByRole('meter')).toHaveCount(0)
  await page.getByRole('button', { name: 'Back' }).click()
  await page.clock.fastForward(100 * 3_600_000)
  await expect(usage).toHaveText('–')
  await expect(usage.getByRole('meter')).toHaveCount(0)
})

test('continue with the other account of the same agent, once it is signed in', async ({ hearthside }) => {
  const { page } = hearthside
  const sections = page.getByRole('navigation', { name: 'Settings' })
  const anthropic = page.getByRole('region', { name: 'Anthropic' })
  const open = async () => {
    await page.keyboard.press('Meta+,')
    await sections.getByRole('button', { name: 'Anthropic' }).click()
  }
  await open()
  await anthropic.getByRole('button', { name: 'Add account' }).click()
  await anthropic.getByLabel('New name').press('Enter')
  await sections.getByRole('button', { name: 'Back' }).click()
  await hearthside.send('limit 3600')
  await expect(card(page).getByRole('button')).toHaveText([/^Continue at/, 'Continue with Codex'])

  await open()
  await anthropic.getByRole('button', { name: 'Sign in' }).click()
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await page.getByLabel('Code', { exact: true }).press('Enter')
  await expect(anthropic).toContainText('me@work.example')
  await sections.getByRole('button', { name: 'Back' }).click()
  await card(page).getByRole('button', { name: 'Continue with Claude · Work' }).press('Enter')
  await expect(page.getByRole('button', { name: /^Model: .* · Work/ })).toBeVisible()
  await expect(hearthside.transcript().getByText('limit 3600')).toHaveCount(2)
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
})

for (const [name, word, dot, why, reason] of [
  ['busy', 'busy', 'Service was busy', 'A temporary problem with the agent’s service', 'API Error: 529 Overloaded.'],
  [
    'out of reach',
    'offline',
    'No connection',
    'can’t be reached. Check your connection.',
    'API Error: Connection refused.',
  ],
] as const)
  test(`try again when the service is ${name}, also after a restart`, async ({ hearthside }) => {
    await hearthside.send(word)
    await expect(hearthside.page.getByRole('region', { name: 'Temporary problem' })).toBeVisible()
    await hearthside.restart()
    const { page } = hearthside
    await expect(page.getByRole('region', { name: 'Temporary problem' }).getByTitle(reason)).toContainText(why)
    await expect(hearthside.transcript()).not.toContainText('API Error')
    await expect(hearthside.sidebar()).toContainText(dot)
    await page.keyboard.press('Meta+Shift+D')
    const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
    await expect(stopped).toContainText(why)
    await expect(stopped).not.toContainText('API Error')
    await stopped.getByRole('button', { name: 'Try again' }).click()
    await hearthside
      .sidebar()
      .getByRole('button', { name: `Claude ${word}` })
      .click()
    await expect(hearthside.transcript()).toContainText('Resumed echo: Go on where you stopped.')
    await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden()
    await expect(hearthside.transcript()).toContainText(reason)
  })

test('go on once signed in again, also after a restart', async ({ hearthside }) => {
  const card = () => hearthside.page.getByRole('region', { name: 'Signed out' })
  await hearthside.send('expired')
  const reason = 'API Error: 401 The login has expired.'
  await expect(card().getByTitle(reason)).toHaveText('Claude’s sign-in no longer works.')
  await expect(hearthside.transcript()).not.toContainText('API Error')
  await expect(card()).toContainText('Run claude login in a terminal.')
  await expect(card().getByRole('button')).toHaveText(['', 'Go on', 'Continue with Codex'])
  await hearthside.restart()
  await expect(hearthside.sidebar()).toContainText('Signed out')
  await hearthside.page.keyboard.press('Meta+Shift+D')
  const stopped = hearthside.page.getByRole('main').getByRole('region', { name: 'Stopped' })
  await expect(stopped).toContainText('Claude’s sign-in no longer works.')
  await expect(stopped.getByRole('button', { name: 'Go on: expired' })).toBeVisible()
  await hearthside.page.keyboard.press('Enter')
  await card().getByRole('button', { name: 'Go on' }).click()
  await expect(hearthside.transcript()).toContainText('Resumed echo: Go on where you stopped.')
  await expect(card()).toBeHidden()
  await expect(hearthside.transcript()).toContainText(reason)
})

test('sign an added account in again from its chat', async ({ hearthside }) => {
  const { page } = hearthside
  const sections = page.getByRole('navigation', { name: 'Settings' })
  const anthropic = page.getByRole('region', { name: 'Anthropic' })
  const card = page.getByRole('region', { name: 'Signed out' })
  await page.keyboard.press('Meta+,')
  await sections.getByRole('button', { name: 'Anthropic' }).click()
  await anthropic.getByRole('button', { name: 'Add account' }).click()
  await anthropic.getByLabel('New name').press('Enter')
  await anthropic.getByRole('button', { name: 'Sign in' }).click()
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await page.getByLabel('Code', { exact: true }).press('Enter')
  await expect(anthropic).toContainText('me@work.example')
  // At once, when the one before is hardly over.
  await anthropic.getByRole('button', { name: 'Sign in again' }).click()
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await anthropic.getByRole('button', { name: 'Cancel' }).click()
  await sections.getByRole('button', { name: 'Back' }).click()
  await hearthside.send('expired')
  // It gets the same message, as nothing was done yet.
  await card.getByRole('button', { name: 'Continue with Claude · Work' }).click()
  await expect(card.getByRole('button')).toHaveText(['Sign in', 'Go on', 'Continue with Claude · Personal', /Codex/])
  await expect(card).not.toContainText('in a terminal')
  await card.getByRole('button', { name: 'Sign in' }).click()
  await anthropic.getByRole('button', { name: 'Sign in again' }).click()
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await page.getByLabel('Code', { exact: true }).press('Enter')
  await expect(anthropic).toContainText('me@work.example')
  await sections.getByRole('button', { name: 'Back' }).click()
  await card.getByRole('button', { name: 'Go on' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: Go on where you stopped.')
  await expect(card).toBeHidden()
})

test('go on after the app was quit while the agent waited for an answer', async ({ hearthside }) => {
  await hearthside.send('ask')
  await expect(hearthside.transcript()).toContainText('Which database?')
  await hearthside.restart()
  await expect(hearthside.transcript()).toContainText(/quit while this waited for your answer:\s+Which database\?/)
  const goOn = hearthside.page.getByRole('button', { name: 'Go on', exact: true })
  // Nothing goes by itself.
  await expect(hearthside.transcript()).not.toContainText('Go on where you stopped.')
  await goOn.press('Enter')
  await expect(hearthside.transcript()).toContainText('Resumed echo: Go on where you stopped.')
  await expect(goOn).toBeHidden()
  await expect(hearthside.page.getByLabel('Message', { exact: true })).toBeFocused()
})

test('go on from the overview, also with a chat that was only looked at', async ({ hearthside }) => {
  await hearthside.send('ask one')
  await expect(hearthside.transcript()).toContainText('Which database?')
  await hearthside.newThread()
  await hearthside.send('wait two')
  await expect(hearthside.sidebar()).toContainText('Working')
  await hearthside.newThread()
  await hearthside.send('limit 3600')
  await expect(card(hearthside.page)).toBeVisible()
  await hearthside.restart()
  const { page } = hearthside
  const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
  const chat = (title: string) => stopped.getByRole('listitem').filter({ hasText: title })
  const inSidebar = (title: string) => hearthside.sidebar().getByRole('button', { name: `Claude ${title}` })
  await inSidebar('ask one').click()
  await expect(page.getByRole('button', { name: 'Go on', exact: true })).toBeVisible()
  await expect(inSidebar('ask one')).toContainText('Cut off')
  await page.keyboard.press('Meta+Shift+d')
  await expect(stopped.getByRole('listitem')).toHaveCount(3)
  await expect(chat('wait two').locator('[data-open]')).toContainText('The app was quit while the agent was working.')

  // In the row, with the look and the one Tab stop of the other buttons there.
  const goOn = chat('ask one').getByRole('button', { name: 'Go on: ask one' })
  const inRow = async () => {
    const [button, open] = [await goOn.boundingBox(), await chat('ask one').locator('[data-open]').boundingBox()]
    return button && open && button.y + button.height <= open.y + open.height
  }
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1300, 800))
  await expect.poll(inRow).toBe(true)
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(700, 800))
  await expect.poll(inRow).toBe(false)
  await expect(goOn).toHaveAttribute('tabindex', '-1')
  await chat('ask one').locator('[data-open]').focus()
  await expect(goOn).toHaveAttribute('tabindex', '0')
  await goOn.click()
  await expect(chat('ask one')).toBeHidden()
  await expect(page.locator('[data-open]').filter({ hasText: 'ask one' })).toBeFocused()
  await expect(page.getByRole('main')).toContainText('Resumed echo: Go on where you stopped.')
  await chat('limit 3600')
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(chat('limit 3600').getByRole('button', { name: /^Continue/ })).toBeHidden()
  await expect(inSidebar('limit 3600')).toContainText('Goes on at')
  await expect(chat('wait two').getByRole('button', { name: 'Go on: wait two' })).toBeVisible()
})

test('use a saved reset of Codex at its limit, but only after a second click', async ({ hearthside }) => {
  const { page } = hearthside
  const saved = join(hearthside.home, 'saved-reset')
  const use = page.getByRole('button', { name: 'Use the saved reset' })
  await hearthside.send('limit 3600')
  await expect(card(page)).toBeVisible()
  // Claude has none.
  await expect(use).toBeHidden()
  const codex = card(page).getByRole('button', { name: 'Continue with Codex' })
  await expect(codex).toBeVisible()
  writeFileSync(saved, 'noEffect 2')
  // Which gets the same message, and stops too.
  await codex.click()
  await expect(card(page)).toContainText(/You have 2 saved resets, the first until .*\d\d:\d\d\./)
  await hearthside.answer(1)
  await use.click()
  await hearthside.asked()
  await expect(use).toBeEnabled()
  expect(readFileSync(saved, 'utf8')).toBe('noEffect 2')

  await hearthside.answer(0)
  await use.click()
  await expect(card(page)).toContainText(
    'The reset was used, but the limit is still reached. You have 1 saved reset, until',
  )
  await expect(card(page)).toBeVisible()
  writeFileSync(saved, 'reset 1')
  await use.click()
  await expect(hearthside.transcript()).toContainText('Echo: Go on where you stopped.')
  await expect(card(page)).toBeHidden()

  await hearthside.send('limit 3600 again.txt')
  await expect(card(page)).toBeVisible()
  await expect(use).toBeHidden()
})

test('go on together with all chats that one crash cut off', async ({ hearthside }) => {
  const inData = <A>(use: (db: DatabaseSync) => A) => {
    const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
    try {
      return use(db)
    } finally {
      db.close()
    }
  }
  const HAS_IT = "SELECT 1 FROM items WHERE json ->> '$.content.text' = ? AND json ->> '$.status' = 'completed'"
  const begin = async (text: string) => {
    await hearthside.newThread()
    await hearthside.send(text)
    await expect.poll(() => inData((db) => db.prepare(HAS_IT).all(text).length)).toBe(1)
  }
  await begin('wait before')
  await hearthside.restart()
  for (const text of ['wait one', 'wait two', 'wait three']) await begin(text)
  // As if the agent of one hadn't got its message yet.
  const UNSENT = "UPDATE items SET json = json_set(json, '$.status', 'running') WHERE json ->> '$.content.text' = ?"
  await hearthside.crash(() => inData((db) => db.prepare(UNSENT).run('wait two')))
  const { page } = hearthside
  await expect(hearthside.sidebar()).toContainText('Cut off')
  await page.keyboard.press('Meta+Shift+d')
  const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
  await expect(stopped.getByRole('listitem')).toHaveCount(4)
  await expect(stopped.getByRole('button', { name: 'Try again: wait two' })).toBeVisible()
  const together = stopped.getByRole('button', { name: /^Go on with/ })
  await expect(together).toHaveText('Go on with 3')
  await together.dblclick()
  await expect(stopped.getByRole('listitem')).toHaveCount(1)
  await expect(stopped).toContainText('wait before')
  await expect(together).toBeHidden()
  await expect(page.getByRole('main').getByText('Resumed echo: Go on where you stopped.')).toHaveCount(2)
  await expect(page.locator('[data-open]:focus')).toBeVisible()

  // Only the one that got its message again still works.
  await hearthside.restart()
  await expect(hearthside.sidebar()).toContainText('Cut off')
  await hearthside.page.keyboard.press('Meta+Shift+d')
  const again = hearthside.page.getByRole('main').getByRole('region', { name: 'Stopped' })
  await expect(again.getByRole('listitem')).toHaveCount(2)
  await expect(again.getByRole('button', { name: /^Go on with/ })).toBeHidden()
})

test('go on with another agent after a quit', async ({ hearthside }) => {
  await hearthside.send('ask')
  await expect(hearthside.transcript()).toContainText('Which database?')
  await hearthside.restart()
  const { page } = hearthside
  await page.getByRole('button', { name: /^Model:/ }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).click()
  await page.getByRole('menuitemradio').first().click()
  await expect(page.getByRole('button', { name: /^Model: GPT/ })).toBeVisible()
  await page.getByRole('button', { name: 'Go on', exact: true }).click()
  await expect(hearthside.transcript()).toContainText(/Echo: .*Go on where you stopped\./s)
})

test('a chat that can’t go on after a limit says why', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  await card(hearthside.page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(hearthside.page)).toBeVisible()
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.prepare("UPDATE threads SET queue = json_set(queue, '$[0].at', ?)").run(Date.now() - 600_000)
  db.prepare("UPDATE projects SET path = path || '-away'").run()
  db.close()
  await hearthside.launch()
  const { page } = hearthside
  await expect(hearthside.transcript()).toContainText('This chat could not go on. This project’s folder is gone')
  await expect(queue(page).getByTitle('Its time has passed. If it stays here, send it yourself')).toBeVisible()
  await expect(queue(page).getByRole('button', { name: 'Send queued' })).toBeVisible()
})

test('go on from the overview when the app was closed at the end of a limit', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  await card(hearthside.page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(hearthside.page).getByTitle('Goes by itself if the app runs then')).toBeVisible()
  await expect(queue(hearthside.page)).not.toContainText('Missed')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const longAgo = Date.now() - 13 * 3_600_000
  db.prepare("UPDATE threads SET queue = json_set(queue, '$[0].at', ?)").run(longAgo)
  db.prepare(
    "UPDATE items SET json = json_set(json, '$.content.obstacle.resetsAt', ?) WHERE json ->> '$.content.obstacle._tag' = 'Limit'",
  ).run(longAgo)
  db.close()
  await hearthside.launch()
  const { page } = hearthside
  await expect(queue(page).getByTitle('More than 12 hours late, so it waits for you')).toHaveText(/^Missed .*\d/)
  await expect(queue(page).getByTitle('Goes by itself if the app runs then')).toHaveCount(0)
  // The queue has a button of its own.
  await expect(card(page).getByRole('button', { name: 'Continue', exact: true })).toBeHidden()
  await page.keyboard.press('Meta+Shift+d')
  const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
  await stopped.getByRole('button', { name: 'Continue: limit 3600' }).click()
  await expect(stopped).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.', { ignoreCase: true })
  await expect(queue(page)).toBeHidden()
})

test('a chat brought back after its time to go on waits for Send, also after a restart', async ({ hearthside }) => {
  await hearthside.send('limit 3600')
  await card(hearthside.page)
    .getByRole('button', { name: /^Continue at/ })
    .click()
  await expect(queue(hearthside.page)).toBeVisible()
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.prepare("UPDATE threads SET archived = 1, queue = json_set(queue, '$[0].at', ?)").run(Date.now() - 600_000)
  db.close()
  await hearthside.launch()
  await hearthside.sidebar().getByRole('button', { name: 'Archived (1)' }).click()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /^Claude limit 3600/ })
    .click()
  await hearthside.sidebar().getByRole('button', { name: 'Bring back limit 3600' }).click()
  const missed = () => queue(hearthside.page).getByTitle('Its time passed while the chat was in the archive')
  await expect(missed()).toHaveText(/^Missed .*\d/)
  await hearthside.restart()
  await expect(missed()).toBeVisible()
  // Longer than the app takes to look for what is due.
  await hearthside.page.waitForTimeout(12_000)
  await expect(missed()).toBeVisible()
  await queue(hearthside.page).getByRole('button', { name: 'Send queued' }).click()
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.', { ignoreCase: true })
  await expect(queue(hearthside.page)).toBeHidden()
})

test('go on after a quit also when the project was moved meanwhile', async ({ hearthside }) => {
  await hearthside.send('ask')
  await expect(hearthside.transcript()).toContainText('Which database?')
  await hearthside.app.close()
  const moved = join(dirname(hearthside.project), 'store')
  renameSync(hearthside.project, moved)
  await hearthside.launch()
  const { app, page } = hearthside
  // Trusts the folder.
  await hearthside.answer(0)
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, moved)
  await page.getByRole('button', { name: 'Choose folder…' }).click()
  await expect(page.getByText('folder is gone: shop')).toBeHidden()
  await page.getByRole('button', { name: 'Go on', exact: true }).click()
  // A new conversation.
  await expect(hearthside.transcript()).toContainText('Echo: Go on where you stopped.')
})

test('try again when the agent did not start', async ({ hearthside }) => {
  const { page } = hearthside
  const again = page.getByRole('button', { name: 'Try again' })
  const broken = join(hearthside.home, 'no-agent')
  writeFileSync(broken, '')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('The fake agent did not start.')
  await expect(again).toBeVisible()
  rmSync(broken)
  await again.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')
  await expect(again).toBeHidden()
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
})

test('try again when an agent’s own follow-up did not reach it', async ({ hearthside }) => {
  const again = hearthside.page.getByRole('button', { name: 'Try again' })
  const broken = join(hearthside.home, 'no-agent')
  writeFileSync(broken, '')
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("INSERT INTO follow_ups (threadId, text, at, byAgent) SELECT id, 'look', 1000 * unixepoch(), 1 FROM threads")
  db.close()
  await expect(hearthside.transcript()).toContainText('The agent’s own follow-up did not reach it', { timeout: 40_000 })
  rmSync(broken)
  await again.click()
  await expect(hearthside.transcript()).toContainText('Sent the agent its own follow-up')
  await expect(hearthside.transcript()).toContainText('Echo: You set this follow-up yourself')
  await expect(again).toBeHidden()
})

test('warn when little of the plan is left', async ({ hearthside }) => {
  const warning = hearthside.page.getByText(/^Plan limit \(5 hours\): 6% left, resets/)
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await expect(warning).toBeHidden()
  await hearthside.send('nearly')
  await expect(warning).toBeVisible()
})

test('warn while another chat keeps the account busy', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('wait')
  await expect(page.getByRole('status').filter({ hasText: 'Working' })).toBeVisible()
  await hearthside.newThread()
  await hearthside.send('nearly')
  await expect(page.getByText(/^Plan limit \(5 hours\): 6% left/)).toBeVisible()
})

test('show what takes the space in the context', async ({ hearthside }) => {
  const { page } = hearthside
  const open = () => page.getByRole('button', { name: 'Context and tokens' }).click()
  const parts = page.getByRole('list', { name: 'What takes the space' })
  await hearthside.send('hello')
  await open()
  await expect(page.getByRole('region', { name: 'Context' })).toContainText(/40k of 200k/i)
  await expect(parts.getByRole('listitem')).toHaveText([/Conversation.*25k.*63%/i, /System prompt.*15k.*38%/i])
  await parts.getByRole('button', { name: /Conversation/ }).click()
  await expect(parts.getByRole('list', { name: 'Conversation' })).toHaveText(/Read.*20k.*Your messages.*5k/i)
  await page.keyboard.press('Escape')

  // Codex only tells how much it is in all.
  await page.getByRole('button', { name: /^Model:/ }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).click()
  await page.getByRole('menuitemradio').first().click()
  await hearthside.send('hello again')
  await expect(hearthside.transcript()).toContainText(/Echo: .*hello again/s)
  await open()
  await expect(parts).toContainText('Instructions, tools and thinking')
  await expect(parts).toContainText('Conversation before it took over')
  await expect(page.getByText('Estimated from the chat')).toBeVisible()
})

test('show the tokens of a chat and of the last days', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await page.getByRole('button', { name: 'Context and tokens' }).click()
  const used = page.getByRole('dialog', { name: 'Used in this chat' })
  await expect(used).toContainText(/11k tokens/i)
  await expect(used).toContainText(/120k from cache/i)
  await expect(used).toContainText('Worth about $0.21 at API prices')
  await page.keyboard.press('Escape')
  await expect(used).toBeHidden()

  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Usage', exact: true }).click()
  await expect(page.getByRole('row', { name: /Claude/ })).toContainText('about $0.21')
  await expect(page.getByRole('row', { name: /shop/ })).toContainText(/11k/i)
  await expect(page.getByRole('list', { name: 'Tokens per day' }).getByRole('listitem')).toHaveCount(30)
})

test('why an account has no models fits in the menu, whatever its words', async ({ hearthside }) => {
  writeFileSync(join(hearthside.home, 'signed-out'), '')
  await hearthside.restart()
  const { page } = hearthside
  await page.getByRole('button', { name: /^Model:/ }).click()
  const menu = page.getByRole('menu', { name: 'Model' })
  const note = menu.getByText('Claude is not signed in.')
  await note.evaluate((element) => {
    element.textContent = `Could not read /${'x'.repeat(80)}`
  })
  expect(await menu.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
})

test('the model menu goes to the model in use, also when its list comes last', async ({ hearthside }) => {
  const slow = join(hearthside.home, 'slow-models')
  const open = async () => {
    writeFileSync(slow, '')
    await hearthside.restart()
    await hearthside.page.getByRole('button', { name: /^Model:/ }).press('Enter')
    await expect(hearthside.page.getByRole('menuitem', { name: 'Sol' })).toBeFocused()
  }
  const opus = () => hearthside.page.getByRole('menuitem', { name: 'Opus' })
  await open()
  rmSync(slow)
  await expect(opus()).toBeFocused()
  await hearthside.page.keyboard.press('ArrowDown')
  await expect(opus()).not.toBeFocused()

  // Whoever has gone on stays there.
  await open()
  await hearthside.page.keyboard.press('ArrowRight')
  const version = hearthside.page.getByRole('menu', { name: 'Sol' }).getByRole('menuitemradio').first()
  await expect(version).toBeFocused()
  rmSync(slow)
  await expect(opus()).toBeVisible()
  await expect(version).toBeFocused()
})

test('go on together with all chats that one limit stopped', async ({ hearthside }) => {
  const { page } = hearthside
  const stopped = page.getByRole('main').getByRole('region', { name: 'Stopped' })
  const begin = async (at: Date) => {
    // Without a zone it is local time.
    const text = `limit ${new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)}`
    for (const nth of [1, 2]) {
      await hearthside.newThread()
      await hearthside.send(`${text} ${nth}`)
      await expect(card(page)).toBeVisible()
    }
    await page.keyboard.press('Meta+Shift+d')
  }
  await begin(new Date(Date.now() + 3_600_000))
  await expect(stopped.getByRole('button', { name: /^Continue at/ })).toHaveCount(2)
  await stopped.getByRole('button', { name: /^Continue 2 on Claude at/ }).dblclick()
  await expect(stopped.getByRole('button', { name: /^Continue/ })).toHaveCount(0)
  await expect(hearthside.sidebar().getByText('Goes on at', { exact: false })).toHaveCount(2)
  await expect(page.locator('[data-open]:focus')).toBeVisible()

  await begin(new Date(Date.now() - 600_000))
  await stopped.getByRole('button', { name: 'Continue 2 on Claude', exact: true }).dblclick()
  await expect(stopped.getByRole('listitem')).toHaveCount(2)
  await expect(page.getByRole('main').getByText('Echo: Go on where you stopped.')).toHaveCount(2)

  // The second half of a double click hits the button of another limit, which takes the place of the first.
  await begin(new Date(Date.now() + 2 * 3_600_000))
  await begin(new Date(Date.now() + 3 * 3_600_000))
  const together = stopped.getByRole('button', { name: /^Continue 2 on Claude at/ })
  await expect(together).toHaveCount(2)
  const box = await together.first().boundingBox()
  if (!box) throw new Error('no button')
  await page.mouse.move(box.x + 10, box.y + 5)
  await page.mouse.down()
  await page.mouse.up()
  await expect(together).toHaveCount(1)
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.waitForTimeout(500)
  await expect(together).toHaveCount(1)
})
