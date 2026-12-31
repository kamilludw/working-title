import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Hearthside, test } from './harness.ts'

test('schedule a chat, run it now, switch it off and delete it', async ({ hearthside }) => {
  const { page } = hearthside
  const project = hearthside.sidebar().getByRole('button', { name: 'shop', exact: true })
  await project.click()
  await hearthside.openRow('Schedules')
  await page.getByRole('button', { name: 'Add schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Morning checks')
  await page.getByLabel('First message').fill('settings please')
  await page.getByRole('button', { name: 'Fri', exact: true }).click()
  await page.getByLabel('Time', { exact: true }).fill('07:15')
  await expect(page.getByLabel('Permission', { exact: true })).toHaveValue('edit')
  await page.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'Morning checks' })
  await expect(row).toContainText('07:15')
  await row.getByRole('button', { name: 'Run Morning checks now' }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Morning checks · / })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('"permission":"edit"')

  await hearthside.restart()
  await hearthside.page.getByRole('button', { name: 'shop', exact: true }).click()
  const again = hearthside.page.getByRole('listitem').filter({ has: hearthside.page.getByRole('switch') })
  await again.getByRole('switch').click()
  await expect(again).toContainText('Off')
  await hearthside.answer(1)
  await again.getByRole('button', { name: 'Delete Morning checks' }).click()
  await again.getByRole('switch').click()
  await expect(again).not.toContainText('Off')
  await hearthside.answer(0)
  await again.getByRole('button', { name: 'Delete Morning checks' }).click()
  await expect(again).toBeHidden()
})

test('a schedule from before Claude finished alone does so once the user chooses it', async ({ hearthside }) => {
  const openForm = async () => {
    await hearthside.page.getByRole('button', { name: 'shop', exact: true }).click()
    await hearthside.page.getByRole('button', { name: 'Change Old checks' }).click()
    return hearthside.page.getByLabel('Permission', { exact: true })
  }
  await hearthside.page.getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Schedules')
  await hearthside.page.getByRole('button', { name: 'Add schedule' }).click()
  await hearthside.page.getByRole('textbox', { name: 'Name' }).fill('Old checks')
  await hearthside.page.getByLabel('First message').fill('look')
  await hearthside.page.getByRole('button', { name: 'Save' }).click()
  await expect(hearthside.page.getByRole('button', { name: 'Change Old checks' })).toBeVisible()
  const file = join(hearthside.home, 'data', 'data.db')
  const db = new DatabaseSync(file)
  const finishes = () => db.prepare('SELECT finishes FROM schedules').get()?.finishes
  expect(finishes()).toBe(1)
  db.exec('UPDATE schedules SET finishes = 0')
  await hearthside.restart()

  let permission = await openForm()
  await expect(permission.locator('option:checked')).toHaveText('Edit files, stop to ask')
  await hearthside.page.getByRole('button', { name: 'Save' }).click()
  await expect(permission).toBeHidden()
  expect(finishes()).toBe(0)
  await hearthside.page.getByRole('button', { name: 'Change Old checks' }).click()
  permission = hearthside.page.getByLabel('Permission', { exact: true })
  await permission.selectOption('Edit files')
  await hearthside.page.getByRole('button', { name: 'Save' }).click()
  await expect(permission).toBeHidden()
  expect(finishes()).toBe(1)
  await hearthside.page.getByRole('button', { name: 'Change Old checks' }).click()
  await expect(permission.getByRole('option')).toHaveText(['Ask first', 'Edit files'])
  db.close()
})

test('a schedule waits for plan that is left over, and its line says from when', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Schedules')
  await page.getByRole('button', { name: 'Add schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Dead code')
  await page.getByLabel('First message').fill('look')
  await page.getByLabel('Repeat').selectOption('When plan is left over')
  await expect(page.getByRole('button', { name: 'Fri', exact: true })).toBeHidden()
  await expect(page.getByText('Once a week, in the last 24 hours')).toBeVisible()
  await page.getByLabel('Agent', { exact: true }).selectOption('Codex')
  await page.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'Dead code' })
  await expect(row).toContainText(/if 30% is left, from (\w{3} )?\d\d:\d\d/)

  await row.getByRole('button', { name: 'Change Dead code' }).click()
  await expect(page.getByLabel('Repeat')).toHaveValue('leftOver')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await row.getByRole('switch').click()
  await expect(row).toContainText('Off')
})

test('see what the last run of a schedule came to, and open it', async ({ hearthside }) => {
  const openProject = () => hearthside.page.getByRole('button', { name: 'shop', exact: true }).click()
  await openProject()
  await hearthside.openRow('Schedules')
  await hearthside.page.getByRole('button', { name: 'Add schedule' }).click()
  await hearthside.page.getByRole('textbox', { name: 'Name' }).fill('Backups')
  await hearthside.page.getByLabel('First message').fill('say All backups are there.')
  await hearthside.page.getByLabel('Repeat').selectOption('Every few hours')
  await hearthside.page.getByLabel('How often').selectOption('each 4 hours')
  await expect(hearthside.page.getByLabel('Tell me each time')).not.toBeChecked()
  // What is chosen survives a look elsewhere.
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await openProject()
  await expect(hearthside.page.getByLabel('How often')).toHaveValue('4')
  await expect(hearthside.page.getByLabel('Tell me each time')).not.toBeChecked()
  await hearthside.page.getByRole('button', { name: 'Save' }).click()
  await hearthside.page.getByRole('button', { name: 'Run Backups now' }).click()
  await expect(hearthside.transcript()).toContainText('All backups are there.')

  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const row = () => db.prepare('SELECT last, tellsEach, every FROM schedules').get()
  await expect.poll(() => JSON.parse(String(row()?.last)).how._tag).toBe('Told')
  expect([row()?.tellsEach, row()?.every]).toEqual([0, 4])
  const last = JSON.parse(String(row()?.last))
  const since = new Date(2026, 0, 24, 14).getTime()
  db.prepare('UPDATE schedules SET last = ?').run(JSON.stringify({ ...last, how: { _tag: 'Same', since } }))
  db.exec('UPDATE threads SET archived = 1')
  db.close()
  await hearthside.restart()
  await openProject()
  const line = hearthside.page.getByRole('button', { name: /nothing new since .*24 Jan/ })
  await expect(line).toBeVisible()
  await hearthside.page.screenshot({ path: test.info().outputPath('schedules.png') })
  await line.click()
  await expect(hearthside.page.getByRole('heading', { level: 1, name: /^Backups · / })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('All backups are there.')
})

test('follow up in a chat later', async ({ hearthside }) => {
  const open = async () => {
    await hearthside.page.keyboard.press('Meta+k')
    await hearthside.page.keyboard.type('follow up')
    await hearthside.page.keyboard.press('Enter')
  }
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await open()
  let form = hearthside.page.getByRole('dialog', { name: 'Follow up' })
  await expect(form.getByLabel('Date and time')).toHaveValue(/T09:30$/)
  await form.getByLabel('Message').fill('did the nightly run pass?')
  // What is typed survives a look elsewhere.
  await hearthside.page.keyboard.press('Escape')
  await expect(form).toBeHidden()
  await open()
  await expect(form.getByLabel('Message')).toHaveValue('did the nightly run pass?')
  // A moment that has passed doesn't.
  await form.getByLabel('Date and time').fill('2020-01-01T09:30')
  await hearthside.page.keyboard.press('Escape')
  await open()
  await expect(form.getByLabel('Message')).toHaveValue('did the nightly run pass?')
  await expect(form.getByLabel('Date and time')).not.toHaveValue(/^2020/)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toBeHidden()

  await hearthside.send('something else')
  await expect(hearthside.transcript()).toContainText('Echo: something else')
  await hearthside.restart()
  const line = hearthside.page.getByRole('region', { name: 'Follow-up' })
  await expect(line).toContainText('09:30')
  await expect(line).toContainText('did the nightly run pass?')
  await line.getByRole('button', { name: 'Change follow-up' }).click()
  form = hearthside.page.getByRole('dialog', { name: 'Follow up' })
  await form.getByLabel('Message').fill('and the backup?')
  await form.getByLabel('Date and time').fill('2020-01-01T09:30')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByLabel('Date and time')).toBeFocused()
  await expect(form.locator('input:invalid')).toHaveCount(1)
  await form.getByLabel('Date and time').fill('2099-01-01T09:30')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(line).toContainText('and the backup?')
  await line.getByRole('button', { name: 'Change follow-up' }).click()
  await form.getByLabel('Message').fill('never mind')
  await hearthside.page.keyboard.press('Escape')
  await expect(form).toBeHidden()
  await hearthside.send('wait')
  await hearthside.page.clock.setFixedTime(new Date(2099, 0, 2))
  await expect(line).toContainText('when this turn ends')
  await line.getByRole('button', { name: 'Delete follow-up' }).click()
  await expect(line).toBeHidden()

  // Neither looking at the form nor what was typed about the deleted one is kept for the next.
  await hearthside.page.clock.setFixedTime(new Date())
  await open()
  await expect(form.getByLabel('Message')).toHaveValue('')
  await hearthside.page.keyboard.press('Escape')
  await expect(form).toBeHidden()
  await hearthside.page.clock.setFixedTime(new Date(2098, 0, 2))
  await open()
  await expect(form.getByLabel('Date and time')).toHaveValue('2098-01-03T09:30')
})

test('see that Claude’s sign-in may end before something planned, until you sign in again', async ({ hearthside }) => {
  const { page } = hearthside
  const LINE = /Claude’s sign-in may end before that, by .*\d\d:\d\d at the latest\./
  /** Signs in again elsewhere, which the window looks for when it is back in front. */
  const endsIn = async (hours: number) => {
    writeFileSync(join(hearthside.home, 'sign-in-ends'), String(hours))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  }
  await endsIn(200)
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('follow up')
  await page.keyboard.press('Enter')
  const form = page.getByRole('dialog', { name: 'Follow up' })
  await form.getByLabel('Date and time').fill('2099-12-31T09:30')
  await expect(form).toContainText(LINE)
  // Long before that it says nothing.
  const soon = new Date(Date.now() + 26 * 3_600_000).toISOString().slice(0, 16)
  await form.getByLabel('Date and time').fill(soon)
  await expect(form).not.toContainText('sign-in')
  await form.getByLabel('Date and time').fill('2099-12-31T09:30')
  await expect(form).toContainText(LINE)
  await endsIn(2_000_000)
  await expect(form).not.toContainText('sign-in')
  await page.keyboard.press('Escape')

  await endsIn(24)
  await hearthside.send('limit 3600')
  const limit = page.getByRole('region', { name: 'Plan limit' })
  await expect(limit).toContainText(LINE)
  await endsIn(200)
  await expect(limit).not.toContainText('sign-in')

  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Schedules')
  await page.getByRole('button', { name: 'Add schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Morning checks')
  await page.getByLabel('First message').fill('look')
  await page.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'Morning checks' })
  await expect(row).toContainText('next')
  await endsIn(24)
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Anthropic' }).click()
  await expect(page.getByRole('region', { name: 'Anthropic' })).toContainText(
    /The sign-in ends by .*\d\d:\d\d, or up to three days before\./,
  )
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await expect(row).toContainText(LINE)
  await endsIn(2_000_000)
  await expect(row).not.toContainText('sign-in')
})

test('a chat that only has a follow-up is in use', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('follow up')
  await page.keyboard.press('Enter')
  const form = page.getByRole('dialog', { name: 'Follow up' })
  await form.getByLabel('Message').fill('did the nightly run pass?')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toBeHidden()
  // There, no chat shows its follow-up.
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  await page.keyboard.press('Meta+n')
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
  await expect(page.getByRole('region', { name: 'Follow-up' })).toBeHidden()
  await expect(hearthside.sidebar().getByRole('button', { name: /^(Claude|Codex) New chat/ })).toHaveCount(2)
})

test('an agent asks to follow up', async ({ hearthside }) => {
  await hearthside.send('remind 2099-12-31T09:30 did the nightly run pass?')
  const question = hearthside.page.getByRole('region', {
    name: /^Follow up Thu, 31 Dec 2099, 09:30 \(in \d+ days\)\?$/,
  })
  await expect(question).toContainText('did the nightly run pass?')
  await question.getByRole('button', { name: 'Allow' }).click()
  const line = hearthside.page.getByRole('region', { name: 'Follow-up' })
  await expect(line).toContainText('did the nightly run pass?')
  await expect(line.getByRole('button', { name: 'Change follow-up' })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('You get that message on 2099-12-31T09:30')
})

test('the app keeps an eye on something with an agent’s script', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('left', 'web-03\teu-west, up 12 days\nweb-07\n')
  await hearthside.send('watch 120 cat left')
  const question = page.getByRole('region', { name: 'Keep an eye on “What is left” every 2 h?' })
  await expect(question).toContainText('cat left')
  await question.getByRole('button', { name: 'Allow' }).click()
  await expect(hearthside.transcript()).toContainText('It looked: 2 left.')

  const line = page.getByRole('region', { name: 'Keeps an eye on' })
  await expect(line).toContainText(/What is left2 left, /)
  await line.getByRole('button', { expanded: false }).click()
  await expect(line.getByRole('listitem').first()).toHaveText('web-03eu-west, up 12 days')
  await expect(line).toContainText(/Looks every 2 h, next /)

  hearthside.write('left', 'web-07\n')
  await line.getByRole('button', { name: 'Look now' }).click()
  await expect(line.getByRole('listitem').last()).toHaveText(/^web-03not seen since /)
  await expect(hearthside.transcript()).toContainText('web-03 is gone. 1 left.')

  rmSync(join(hearthside.project, 'left'))
  await line.getByRole('button', { name: 'Look now' }).click()
  await expect(line).toContainText('Couldn’t look: cat: left: No such file or directory')
  await expect(line).toContainText('1 left')

  await hearthside.restart()
  const kept = hearthside.page.getByRole('region', { name: 'Keeps an eye on' })
  await expect(kept).toContainText('1 left')
  await expect(kept).toContainText('couldn’t look since')
  await kept.getByRole('button', { name: 'Stop keeping an eye on it' }).click()
  await expect(kept).toBeHidden()
})

/** A schedule's chat that waits for an AWS sign-in, which works once `signedIn` is there. */
const missSignIn = async (hearthside: Hearthside, message: string) => {
  const { home } = hearthside
  const [bin, signedIn] = [join(home, 'bin'), join(home, 'signed-in')]
  mkdirSync(bin)
  const expired = 'The SSO session associated with this profile has expired'
  writeFileSync(join(bin, 'aws'), `#!/bin/sh\n[ -e '${signedIn}' ] && exit 0\necho '${expired}' >&2\nexit 255\n`, {
    mode: 0o755,
  })
  // First also after the login shell has put its own before it: the real one must never be asked.
  for (const file of ['.zprofile', '.zshrc']) writeFileSync(join(home, file), `export PATH='${bin}':"$PATH"\n`)
  const env = { PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/zsh', ZDOTDIR: home }
  await hearthside.app.close()
  await hearthside.launch(env)

  const { page } = hearthside
  await page.getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Schedules')
  await page.getByRole('button', { name: 'Add schedule' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Backups')
  await page.getByLabel('First message').fill(message)
  await page.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('button', { name: 'Run Backups now' }).click()
  await expect(hearthside.transcript()).toContainText('the AWS sign-in has expired')
  return { env, signedIn }
}

test('a schedule that missed your AWS sign-in goes on once that works', async ({ hearthside }) => {
  const { env, signedIn } = await missSignIn(hearthside, 'aws s3 ls --profile prod')
  const { page } = hearthside
  const line = page.getByRole('list', { name: 'Queue' }).getByRole('listitem')
  await expect(line).toContainText('after your AWS sign-in (prod)')
  await expect(line).toContainText('The AWS sign-in works again.')
  await expect(line.getByRole('button', { name: 'Send queued' })).toBeVisible()

  writeFileSync(signedIn, '')
  await hearthside.app.close()
  await hearthside.launch(env)
  await expect(hearthside.transcript()).toContainText('Went on by itself after your AWS sign-in')
  await expect(hearthside.page.getByRole('list', { name: 'Queue' })).toBeHidden()
})

test('your own message is what you send while the chat also waits for your AWS sign-in', async ({ hearthside }) => {
  const { env } = await missSignIn(hearthside, 'aws s3 ls --profile prod')
  await expect(hearthside.page.getByRole('list', { name: 'Queue' })).toBeVisible()
  await hearthside.app.close()
  // As after a Stop of what the app had it do meanwhile.
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const own = JSON.stringify({ id: 'own', text: 'say pushed', images: [] })
  db.prepare("UPDATE threads SET queue = json_insert(queue, '$[#]', json(?)) WHERE queue != '[]'").run(own)
  db.close()
  await hearthside.launch(env)
  const queue = hearthside.page.getByRole('list', { name: 'Queue' })
  await expect(queue.getByRole('listitem')).toHaveCount(2)
  await expect(queue.getByRole('button', { name: 'Send queued' })).toHaveCount(1)
  await queue.getByRole('listitem').last().getByRole('button', { name: 'Send queued' }).click()
  await expect(hearthside.transcript().getByText('pushed', { exact: true })).toBeVisible()
  await expect(queue).toBeHidden()
  await expect(hearthside.transcript()).not.toContainText('The AWS sign-in works again.')
})

test('a chat that waits for your AWS sign-in still offers to fix a failed check', async ({ hearthside }) => {
  await missSignIn(hearthside, 'aws s3 ls --profile prod &')
  const { page } = hearthside
  const chat = hearthside.transcript()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('echo no; exit 1')
  await page.getByLabel('Check command').press('Enter')
  await hearthside
    .sidebar()
    .getByRole('button', { name: /Backups/ })
    .first()
    .click()
  hearthside.write('a.txt', 'new')
  await page.getByRole('button', { name: 'Stop make' }).click()
  await expect(chat.getByText('Woke up.')).toBeVisible()
  await expect(page.getByRole('list', { name: 'Queue' })).toContainText('after your AWS sign-in (prod)')
  await expect(chat.getByRole('button', { name: 'Fix until it passes' })).toBeVisible()
})
