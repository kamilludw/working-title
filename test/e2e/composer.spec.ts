import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Locator } from '@playwright/test'
import type { Item, ItemContent } from '../../src/shared/domain.ts'
import { checksOf, FakeGh, rawPullRequest } from '../fakeGh.ts'
import { expect, type Hearthside, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const button = ({ page }: Hearthside, name: string) => page.getByRole('button', { name, exact: true })
const queue = ({ page }: Hearthside) => page.getByRole('list', { name: 'Queue' }).getByRole('listitem')
/** As slow as a hand: what the first click does is there before the second one. */
const doubleClick = async (target: Locator) => {
  const at = await target.boundingBox()
  if (!at) throw new Error('It is not there.')
  const { mouse } = target.page()
  await mouse.move(at.x + at.width / 2, at.y + at.height / 2)
  for (const clickCount of [1, 2]) {
    await mouse.down({ clickCount })
    await mouse.up({ clickCount })
    await target.page().waitForTimeout(250)
  }
}

test('see what an agent left running, and stop it', async ({ hearthside }) => {
  await hearthside.send('serve')
  const running = hearthside.page.getByRole('list', { name: 'Running in the background' })
  await expect(running).toContainText('pnpm dev')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await running.getByRole('button', { name: 'Stop pnpm dev' }).click()
  await expect(running).toBeHidden()
})

test('see the newest line of what was left running, and how old it is', async ({ hearthside }) => {
  const running = hearthside.page.getByRole('list', { name: 'Running in the background' })
  // As if that was five minutes ago.
  await hearthside.send('forward -5')
  await expect(hearthside.transcript()).toContainText('It is later.')
  await hearthside.send('serve and print')
  await expect(running.getByRole('listitem')).toHaveText('pnpm devReady on port 51735 min agoStop pnpm dev')
  await expect(hearthside.transcript()).toContainText('It runs.')
  await hearthside.send('forward 5')
  await expect(hearthside.transcript().getByText('It is later.')).toHaveCount(2)
  hearthside.goOn()
  await expect(running.getByRole('listitem')).toHaveText('pnpm devGET /cart 200Stop pnpm dev')
  // It is still there for a window that is opened anew.
  await hearthside.page.reload()
  await expect(running.getByRole('listitem')).toHaveText('pnpm devGET /cart 200Stop pnpm dev')
})

test('see when an agent wakes itself', async ({ hearthside }) => {
  const line = hearthside.page.getByText(/^Wakes itself at \d/)
  await hearthside.send('timer 60')
  await expect(line).toBeVisible()
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  await expect(hearthside.page.getByText(/I look again later\. · Wakes itself at \d/)).toBeVisible()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /timer 60/ })
    .first()
    .click()
  await hearthside.send('hold')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await expect(line).toBeHidden()
  hearthside.goOn()
  await expect(line).toBeVisible()
  // One that is over is no longer shown.
  await hearthside.send('timer 0')
  await expect(line).toBeHidden()
  await expect(button(hearthside, 'Stop')).toBeHidden()
  await expect(line).toBeHidden()
})

test('see after a quit what it ended, and go on after a timer', async ({ hearthside }) => {
  await hearthside.send('serve')
  await expect(hearthside.transcript()).toContainText('It runs.')
  await hearthside.newThread()
  await hearthside.send('timer 60')
  await expect(hearthside.transcript()).toContainText('I look again later.')
  await hearthside.newThread()
  await hearthside.restart()
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  const stopped = page.getByRole('region', { name: 'Stopped' })
  const unread = page.getByRole('region', { name: 'Unread' })
  await expect(unread).toContainText('Quitting ended what was still running: pnpm dev')
  await expect(stopped).toContainText('Quitting ended the timer that Claude had set.')
  await stopped.getByRole('button', { name: 'Go on: timer 60' }).click()
  await expect(stopped).toBeHidden()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /timer 60/ })
    .first()
    .click()
  await expect(hearthside.transcript()).toContainText('echo: Go on where you stopped.', { ignoreCase: true })
})

test('Codex can work for a day: it says until when it rests, and Enter wakes it', async ({ hearthside }) => {
  const { page } = hearthside
  const effort = page.getByRole('combobox', { name: 'Effort' })
  await page.getByRole('button', { name: 'Model:' }).press('Enter')
  // The menu puts the focus there just after it opened.
  await expect(page.getByRole('menuitem', { name: 'Opus' })).toBeFocused()
  await page.getByRole('menuitem', { name: 'Sol' }).press('ArrowRight')
  for (const key of ['ArrowDown', 'Enter']) await page.keyboard.press(key)
  await expect(page.getByRole('button', { name: 'Model:' })).toHaveText(/GPT-5.6-Sol/)
  await effort.selectOption('persistent')
  await expect(page.getByTitle('Goes on for up to a day, and can use far more of your plan.')).toBeVisible()

  await hearthside.send('rest 7200')
  const status = hearthside
    .transcript()
    .getByRole('status')
    .filter({ hasText: /Resting|Working/ })
  await expect(status).toHaveText(/^Resting until \d\d:\d\d$/)
  await expect(hearthside.transcript()).toContainText('pnpm dev')
  await page.keyboard.press('Meta+Shift+d')
  await expect(page.getByText(/^Resting until \d\d:\d\d$/)).toBeVisible()
  await hearthside
    .sidebar()
    .getByRole('button', { name: /rest 7200/ })
    .first()
    .click()

  await box(hearthside).fill('come back')
  await expect(button(hearthside, 'Queue')).toBeHidden()
  await expect(button(hearthside, 'Send')).toBeVisible()
  await box(hearthside).press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: come back')

  await hearthside.send('rest 7200')
  await expect(status).toHaveText(/^Resting until/)
  hearthside.goOn()
  await expect(status).toHaveText(/^Working…/)
  await button(hearthside, 'Stop').click()

  // What waits to be allowed isn't stopped by a stray word.
  await hearthside.send('approve')
  const allow = button(hearthside, 'Allow once')
  await expect(allow).toBeVisible()
  await box(hearthside).fill('yes')
  await expect(button(hearthside, 'Queue')).toBeVisible()
  await box(hearthside).press('Enter')
  await expect(queue(hearthside)).toHaveText(['yes'])
  await expect(allow).toBeVisible()
  await queue(hearthside).getByRole('button', { name: 'Delete' }).click()
  await button(hearthside, 'Stop').click()

  // Neither the other models of a comparison nor a new chat take it over.
  await box(hearthside).fill('what now?')
  await page.getByRole('button', { name: 'Compare models…' }).click()
  const compared = page.getByRole('dialog').getByRole('combobox', { name: 'Effort' })
  await expect(compared.first()).toHaveValue('persistent')
  await expect(compared.last()).not.toHaveValue('persistent')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+n')
  await expect(effort).toHaveValue('low')
})

test('queue messages while the agent works, and change or drop them', async ({ hearthside }) => {
  const message = box(hearthside)
  await hearthside.send('hold on')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await expect(button(hearthside, 'Queue')).toBeHidden()
  for (const text of ['first', 'second']) await hearthside.send(text)
  await expect(queue(hearthside)).toHaveText(['first', 'second'])
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Echo: second')
  await expect(hearthside.transcript()).toHaveText(/hold on.*Done at last.*first.*Echo: first.*second.*Echo: second/s)
  await expect(queue(hearthside)).toHaveCount(0)

  await hearthside.send('wait for it')
  for (const text of ['one', 'two', 'three']) await hearthside.send(text)
  await message.fill('and more')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await expect(button(hearthside, 'Queue')).toBeVisible()
  await queue(hearthside).nth(1).getByRole('button', { name: 'Edit' }).click()
  await expect(message).toHaveValue('two\n\nand more')
  await expect(message).toBeFocused()
  await queue(hearthside).nth(1).getByRole('button', { name: 'Delete' }).click()
  await expect(queue(hearthside)).toHaveText(['one'])

  // Once does nothing, however often.
  for (let i = 0; i < 3; i++) {
    await message.press('Escape')
    await hearthside.page.waitForTimeout(1_100)
  }
  // By the time the queue has changed, a Stop would have ended it.
  await hearthside.send('late')
  await expect(queue(hearthside)).toHaveText(['one', 'late'])
  await queue(hearthside).nth(1).getByRole('button', { name: 'Delete' }).click()
  await expect(queue(hearthside)).toHaveText(['one'])
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await message.press('Escape')
  await message.press('Escape')
  await expect(button(hearthside, 'Stop')).toBeHidden()
  await expect(queue(hearthside)).toHaveText(['oneSend queued'])

  await hearthside.restart()
  await expect(queue(hearthside)).toHaveText(['oneSend queued'])
  await expect(hearthside.transcript()).not.toContainText('Echo: one')
  await button(hearthside, 'Send queued').click()
  await expect(hearthside.transcript()).toContainText('echo: one')
  await expect(queue(hearthside)).toHaveCount(0)
})

test('send at once with ⌘Enter, and bring back the last message with ⌘↑', async ({ hearthside }) => {
  const message = box(hearthside)
  await hearthside.send('wait for it')
  await hearthside.send('later')
  await expect(hearthside.page.getByText('Working…')).toBeVisible()
  await message.fill('urgent')
  await message.press('Meta+Enter')
  await expect(hearthside.transcript()).toHaveText(/wait for it.*urgent.*Echo: urgent.*later.*Echo: later/s)
  // The agent went on with it, so the files are only kept with the messages around it.
  const undo = (name: RegExp) => hearthside.transcript().getByRole('button', { name })
  await expect(undo(/^Put the files back/)).toHaveCount(2)
  await expect(undo(/^Sent while the agent worked/)).toBeDisabled()
  await expect(message).toHaveValue('')
  await message.press('Meta+ArrowUp')
  await expect(message).toHaveValue('later')
  await message.fill('also when idle')
  await message.press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('Echo: also when idle')
  await hearthside.send('wait again')
  await hearthside.send('queued')
  await expect(queue(hearthside)).toHaveCount(1)
  await message.press('Meta+ArrowUp')
  await expect(message).toHaveValue('queued')
  await expect(queue(hearthside)).toHaveCount(0)
})

test('a message that the agent has but did not read can only be changed after Stop', async ({ hearthside }) => {
  const message = box(hearthside)
  await hearthside.send('wait for it')
  await expect(hearthside.page.getByText('Working…')).toBeVisible()
  await message.fill('unread')
  await message.press('Meta+Enter')
  await expect(queue(hearthside)).toHaveText(['unreadRead after this step'])
  await hearthside.send('later')
  await expect(queue(hearthside).nth(1).getByRole('button')).toHaveCount(2)
  await queue(hearthside).nth(1).getByRole('button', { name: 'Delete' }).click()
  await expect(queue(hearthside)).toHaveCount(1)
  await message.press('Meta+ArrowUp')
  await expect(message).toHaveValue('wait for it')
  await button(hearthside, 'Stop').click()
  await queue(hearthside).getByRole('button', { name: 'Delete' }).click()
  await expect(queue(hearthside)).toHaveCount(0)
})

test('a double click on a card answers that one, not the next', async ({ hearthside }) => {
  const { page } = hearthside
  const second = page.getByRole('region', { name: 'Run the second command?' })
  const allow = page.getByRole('button', { name: 'Allow once' })
  for (const message of ['approve both', 'approve twice']) {
    await hearthside.send(message)
    await doubleClick(allow.first())
    await expect(second).toBeVisible()
    await expect(allow).toHaveCount(1)
    // A second click that did count would have arrived by now.
    await page.waitForTimeout(500)
    await expect(second).toBeVisible()
    // One click, or a key, is enough.
    if (message === 'approve both') await allow.click()
    else await allow.press('Enter')
    await expect(second).toBeHidden()
    await expect(hearthside.transcript().getByText('You chose accept')).toHaveCount(message === 'approve both' ? 1 : 2)
  }
})

test('a double click on Send or Queue does not stop the agent', async ({ hearthside }) => {
  const [message, stop] = [box(hearthside), button(hearthside, 'Stop')]
  await message.fill('wait for it')
  await doubleClick(button(hearthside, 'Send'))
  await expect(stop).toBeVisible()
  await message.fill('unread one')
  await doubleClick(button(hearthside, 'Queue'))
  await expect(queue(hearthside)).toHaveCount(1)
  // A second click that did count would have ended it by now.
  await hearthside.page.waitForTimeout(500)
  await expect(stop).toBeVisible()

  await stop.click()
  await expect(stop).toBeHidden()
  await button(hearthside, 'Send queued').click()
  await expect(hearthside.transcript()).toContainText('Echo: unread one')
  await hearthside.send('wait again')
  await stop.press('Enter')
  await expect(stop).toBeHidden()
})

test('a double click on the bin of a queued message deletes that one only', async ({ hearthside }) => {
  await hearthside.send('wait for it')
  for (const text of ['one', 'two', 'three']) await hearthside.send(text)
  await expect(queue(hearthside)).toHaveCount(3)
  await doubleClick(queue(hearthside).nth(2).getByRole('button', { name: 'Delete' }))
  // A second click that did count would have arrived before this.
  await hearthside.send('four')
  await expect(queue(hearthside)).toHaveText(['one', 'two', 'four'])
})

test('decline and say why, with what is in the message box', async ({ hearthside }) => {
  const why = button(hearthside, 'Decline and say why')
  const message = box(hearthside)
  await hearthside.send('approve this')
  await expect(button(hearthside, 'Decline')).toBeVisible()
  // The card says it all, so the step only comes with the answer.
  const command = hearthside.transcript().getByRole('group').filter({ hasText: 'make test' })
  await expect(command).toHaveCount(0)
  await expect(why).toBeHidden()
  await message.fill('Use pnpm.')
  await expect(why).toBeVisible()
  await message.fill('')
  await expect(why).toBeHidden()

  await message.fill('Use pnpm.')
  await why.press('Enter')
  await expect(hearthside.transcript()).toContainText(
    /Run this command\? make test\s*Use pnpm\..*You said no: Use pnpm\./s,
  )
  await expect(command).toHaveText('make testdeclined')
  await expect(message).toHaveValue('')
  await expect(message).toBeFocused()

  // The next message may wait in the box: a plain no leaves it there.
  await hearthside.send('approve again')
  await message.fill('Then this.')
  await button(hearthside, 'Decline').click()
  await expect(hearthside.transcript()).toContainText('You chose decline')
  await expect(message).toHaveValue('Then this.')

  // What can't be passed on comes back.
  await hearthside.send('approve more')
  await expect(button(hearthside, 'Decline')).toBeVisible()
  await message.fill('Because.')
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON items BEGIN SELECT RAISE(FAIL, 'odd'); END")
  await why.press('Enter')
  await expect(hearthside.page.getByRole('alert')).toBeVisible()
  await expect(message).toHaveValue('Because.')
  await expect(message).toBeFocused()
  db.exec('DROP TRIGGER broken')
  db.close()
})

test('a step that printed something before it asks says that it waits', async ({ hearthside }) => {
  await hearthside.send('approve outside')
  await expect(button(hearthside, 'Allow once')).toBeVisible()
  const command = hearthside.transcript().getByRole('group').filter({ hasText: 'make test' })
  await expect(command).toHaveText('make testwaiting')
  await button(hearthside, 'Allow once').click()
  await expect(command).toHaveText('make test')
})

test('a step found in all chats leads to the card that asks for it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('approve this')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await expect(card).toBeVisible()
  await expect(box(hearthside)).toBeFocused()
  const find = async () => {
    await page.keyboard.press('Meta+Shift+k')
    await page.keyboard.type('make test')
    await expect(page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option')).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(card).toBeFocused()
  }
  await find()
  // Also from another chat.
  await hearthside.newThread()
  await find()
  await button(hearthside, 'Allow once').click()
  await expect(hearthside.transcript()).toContainText('You chose accept')
  // The step is there now, but it is no longer what the user goes to.
  await expect(button(hearthside, 'Jump to latest')).toBeHidden()
})

test('a change that waits for permission has its colours, and all of it is there', async ({ hearthside }) => {
  await hearthside.send('approve changes')
  const card = hearthside.page.getByRole('region', { name: 'Apply these file changes?' })
  await expect(card).toContainText(/update README.md\s+add notes.md\s+add empty.txt/)
  await expect(card).toContainText('Allows writing to /etc')
  await expect(card).toContainText('add empty.txt (empty)')
  await expect(card.getByText('+Open.')).toHaveClass(/text-good/)
  await expect(card.getByText('-# Shop')).toHaveClass(/text-bad/)
  await expect(card.getByText('+- two')).toHaveClass(/text-good/)
})

test('go on when a choice can’t be saved', async ({ hearthside }) => {
  const { page } = hearthside
  const permissions = page.getByRole('combobox', { name: 'Permissions' })
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON threads BEGIN SELECT RAISE(FAIL, 'odd'); END")
  await permissions.selectOption('Full access')
  await expect(page.getByRole('alert')).toContainText('This could not be saved. odd')
  await expect(permissions).toHaveValue('ask')
  expect(readFileSync(join(hearthside.home, 'data', 'logs', 'backend.log'), 'utf8')).toContain('died SqlError')
  db.exec('DROP TRIGGER broken')
  db.close()
  await hearthside.send('settings please')
  await expect(hearthside.transcript()).toContainText('"permission":"ask"')
})

test('show what a follow-up made of the permission, also in the open chat', async ({ hearthside }) => {
  const permissions = hearthside.page.getByRole('combobox', { name: 'Permissions' })
  await permissions.selectOption('Full access')
  await hearthside.send('settings please')
  await expect(hearthside.transcript()).toContainText('"permission":"full"')
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("INSERT INTO follow_ups (threadId, text, at, byAgent) SELECT id, 'look', 1000 * unixepoch(), 0 FROM threads")
  db.close()
  await expect(hearthside.transcript()).toContainText('echo: look', { timeout: 40_000 })
  await expect(permissions).toHaveValue('edit')
  await permissions.selectOption('Full access')
  await hearthside.send('settings again')
  await expect(hearthside.transcript().getByText('"permission":"full"')).toHaveCount(2)
  await expect(permissions).toHaveValue('full')
})

test('name a file with @', async ({ hearthside }) => {
  const { page } = hearthside
  const message = box(hearthside)
  const files = page.getByRole('listbox', { name: 'Files' }).getByRole('option')
  for (const path of ['src/price.ts', 'src/prices/list.ts', 'docs/my notes.md']) hearthside.write(path, '')
  await message.pressSequentially('see @price')
  await expect(files).toHaveText(['price.tssrc/', 'list.tssrc/prices/'])
  await message.press('Enter')
  await expect(message).toHaveValue('see src/price.ts ')
  await message.pressSequentially('and @notes')
  await files.first().click()
  await expect(message).toHaveValue('see src/price.ts and "docs/my notes.md" ')
  await expect(message).toBeFocused()

  // Also in the middle, and Escape leaves it alone.
  await message.fill('now')
  await message.press('Home')
  await message.pressSequentially('@READ')
  await expect(files).toHaveText(['README.md'])
  await message.press('Escape')
  await expect(files).toHaveCount(0)
  await message.press('Backspace')
  await message.press('Tab')
  await expect(message).toHaveValue('README.md now')
  await message.pressSequentially('x')
  await expect(message).toHaveValue('README.md xnow')
  await message.fill('me@example.com')
  await expect(files).toHaveCount(0)
  await message.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: me@example.com')
})

/** Pastes or drops a picture that the page draws. */
const give = (
  { page }: Hearthside,
  how: 'paste' | 'drop',
  width: number,
  type = 'image/png',
  height = Math.round(width / 2),
) =>
  box({ page } as Hearthside).evaluate(
    async (element, { height, how, type, width }) => {
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')
      if (!context) return
      context.fillStyle = 'teal'
      context.fillRect(0, 0, width, height)
      context.fillStyle = 'gold'
      context.fillRect(width / 4, height / 4, width / 2, height / 2)
      context.fillStyle = 'black'
      context.font = '40px sans-serif'
      for (let y = 1_000; y < height; y += 1_000) context.fillText(`row ${y}`, 20, y)
      const data = new DataTransfer()
      data.items.add(new File([await canvas.convertToBlob({ type: 'image/png' })], 'a.png', { type }))
      const options = { bubbles: true, cancelable: true }
      element.dispatchEvent(
        how === 'paste'
          ? new ClipboardEvent('paste', { ...options, clipboardData: data })
          : new DragEvent('drop', { ...options, dataTransfer: data }),
      )
    },
    { height, how, type, width },
  )

test('Enter waits for the list of skills or files, and then picks from it', async ({ hearthside }) => {
  const enterEarly = async (text: string, meanwhile = async () => {}) => {
    await expect(box(hearthside)).toBeVisible()
    await hearthside.beforeAnswers(async () => {
      await box(hearthside).fill('')
      await hearthside.page.keyboard.type(text)
      await hearthside.page.keyboard.press('Enter')
      await meanwhile()
    })
  }
  await enterEarly('/find')
  await expect(box(hearthside)).toHaveValue('/find-skills ')
  await enterEarly('see @READ')
  await expect(box(hearthside)).toHaveValue('see README.md ')
  await expect(hearthside.transcript()).not.toContainText('find')

  // What isn't in the list may be a command of the agent's own.
  await hearthside.restart()
  await enterEarly('/nothing', () => expect(box(hearthside)).toHaveValue('/nothing'))
  await expect(hearthside.transcript()).toContainText('Echo: /nothing')

  // Whoever goes to another app still wants it sent. The box keeps the focus in the window then.
  await hearthside.restart()
  await enterEarly('/find', () => hearthside.page.keyboard.press('Meta'))
  await expect(box(hearthside)).toHaveValue('/find-skills ')
  await enterEarly('see @READ', () =>
    box(hearthside).evaluate((field) => void field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))),
  )
  await expect(box(hearthside)).toHaveValue('see README.md ')

  // Whoever goes on typing isn't done.
  await hearthside.restart()
  await enterEarly('/find', () => hearthside.page.keyboard.type('-'))
  await hearthside.page.waitForTimeout(500)
  await expect(box(hearthside)).toHaveValue('/find-')

  await hearthside.app.close()
  writeFileSync(join(hearthside.home, 'signed-out'), '')
  await hearthside.launch()
  await enterEarly('/finding')
  await expect(box(hearthside)).toHaveValue('')
})

test('Enter leaves a template alone while a skill may have that name', async ({ hearthside }) => {
  const openProject = () => hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const type = async (text: string) => {
    await box(hearthside).fill('')
    await hearthside.page.keyboard.type(text)
    await expect(hearthside.page.getByRole('option', { name: 'Find skills fast' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
  }
  const { page } = hearthside
  await openProject()
  await hearthside.openRow('Templates')
  await page.getByRole('button', { name: 'Add template' }).click()
  await page.getByLabel('Name', { exact: true }).fill('Find skills fast')
  await page.getByLabel('Template message').fill('Tidy up')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Tidy up')).toBeVisible()
  await hearthside.sidebar().getByText('New chat', { exact: true }).click()
  await expect(box(hearthside)).toBeVisible()
  await hearthside.beforeAnswers(async () => {
    await type('/find-skills')
    await hearthside.page.keyboard.press('Enter')
    await expect(box(hearthside)).toHaveValue('/find-skills')
  })
  await expect(hearthside.transcript()).toContainText('Echo: /find-skills')
  await expect(box(hearthside)).toHaveValue('')

  await hearthside.restart()
  await expect(box(hearthside)).toBeVisible()
  // Until the templates are there.
  await openProject()
  await expect(hearthside.page.getByText('Tidy up')).toBeVisible()
  await hearthside.sidebar().getByText('/find-skills', { exact: true }).click()
  await expect(box(hearthside)).toBeVisible()
  await hearthside.beforeAnswers(async () => {
    // Whoever chooses it means it.
    await type('/find-skills')
    await hearthside.page.keyboard.press('ArrowDown')
    await hearthside.page.keyboard.press('Enter')
    await expect(box(hearthside)).toHaveValue('Tidy up')
    await type('/find')
    await hearthside.page.keyboard.press('Enter')
    await expect(box(hearthside)).toHaveValue('/find')
  })
  await expect(box(hearthside)).toHaveValue('Tidy up')
})

test('paste a table as text, though it comes with a picture of it', async ({ hearthside }) => {
  const prevented = (text: string, name: string) =>
    box(hearthside).evaluate(
      (element, { name, text }) => {
        const data = new DataTransfer()
        data.items.add(text, 'text/plain')
        data.items.add(new File(['x'], name, { type: 'image/png' }))
        return !element.dispatchEvent(
          new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
        )
      },
      { name, text },
    )
  expect(await prevented('a\tb', 'image.png')).toBe(false)
  // Finder adds the name of a copied file.
  expect(await prevented('shot.png', 'shot.png')).toBe(true)
})

test('keep what is typed while a queued message comes back', async ({ hearthside }) => {
  await hearthside.send('wait for it')
  await hearthside.send('queued')
  await expect(queue(hearthside)).toHaveCount(1)
  await box(hearthside).evaluate((element) => {
    document.querySelector<HTMLButtonElement>('[aria-label="Queue"] button[aria-label="Edit queued"]')?.click()
    ;(element as HTMLTextAreaElement).focus()
    document.execCommand('insertText', false, 'typed')
  })
  await expect(box(hearthside)).toHaveValue('queued\n\ntyped')

  await box(hearthside).fill('')
  await give(hearthside, 'paste', 100)
  await expect(hearthside.page.getByRole('button', { name: 'Remove image' })).toBeVisible()
  await box(hearthside).press('Enter')
  await queue(hearthside).getByRole('button', { name: 'Edit' }).click()
  await expect(queue(hearthside)).toHaveCount(0)
  await box(hearthside).pressSequentially('ab')
  await expect(box(hearthside)).toHaveValue('ab')
})

test('answer questions with what you type, but nothing else that waits', async ({ hearthside }) => {
  const { page } = hearthside
  const card = page.getByRole('form', { name: 'Questions' })
  const answer = page.getByRole('button', { name: 'Answer', exact: true }).last()
  const answers = hearthside.transcript().locator('dl')
  await hearthside.newThread()
  await hearthside.send('hold')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await hearthside.send('ask me')
  await hearthside.send('later')
  await expect(queue(hearthside)).toHaveCount(2)
  await box(hearthside).fill('begun before')
  hearthside.goOn()
  await expect(card).toBeVisible()
  await card.getByRole('radio', { name: 'SQLite' }).check()
  await box(hearthside).focus()
  await expect(answer).toHaveAttribute('title', /what you chose/)

  // Nor is this an answer.
  await box(hearthside).fill('/compact')
  await expect(button(hearthside, 'Queue')).toBeVisible()
  await box(hearthside).fill('see this')
  await give(hearthside, 'paste', 100)
  await expect(page.getByRole('list', { name: 'Images' }).getByRole('listitem')).toHaveCount(1)
  await expect(button(hearthside, 'Queue')).toBeVisible()
  await page.getByRole('button', { name: 'Remove image' }).click()

  await box(hearthside).fill('and all parts')
  await box(hearthside).press('Enter')
  await expect(answers).toHaveText(/^Which database\? Which parts first\?Which database\?\s+SQLite\s+and all parts$/)
  await expect(card).toHaveCount(0)
  await expect(box(hearthside)).toHaveValue('')
  await expect(box(hearthside)).toBeFocused()
  // What was queued before still came after.
  await expect(hearthside.transcript()).toContainText('Echo: later')
  await expect(hearthside.transcript().getByText('and all parts')).toHaveCount(2)

  // At once is no different.
  await hearthside.send('ask me')
  await expect(card).toBeVisible()
  await box(hearthside).fill('Postgres')
  await box(hearthside).press('Meta+Enter')
  await expect(hearthside.transcript()).toContainText('You said {"_tag":"Words","text":"Postgres"}')

  await hearthside.send('approve')
  await expect(button(hearthside, 'Allow once')).toBeVisible()
  await box(hearthside).fill('yes')
  await expect(button(hearthside, 'Queue')).toBeVisible()
  await box(hearthside).press('Enter')
  await expect(queue(hearthside)).toHaveCount(1)
  await expect(button(hearthside, 'Allow once')).toBeVisible()
})

test('send images', async ({ hearthside }) => {
  const images = () => hearthside.page.getByRole('list', { name: 'Images' }).getByRole('listitem')
  await give(hearthside, 'paste', 400)
  await expect(images()).toHaveCount(1)
  await give(hearthside, 'drop', 3_000)
  await expect(images()).toHaveCount(2)
  const widths = () =>
    images()
      .locator('img')
      .evaluateAll((all) => all.map((image) => (image as HTMLImageElement).naturalWidth))
  await expect.poll(widths).toEqual([400, 2_000])
  await give(hearthside, 'paste', 100, 'image/tiff')
  await expect(hearthside.page.getByRole('alert')).toContainText('Only PNG, JPEG, GIF and WebP')
  await hearthside.sidebar().getByRole('button', { name: 'Pin New chat' }).click()
  await expect(hearthside.sidebar().getByRole('button', { name: 'Unpin New chat' })).toBeVisible()
  await expect(hearthside.page.getByRole('alert')).toBeVisible()
  await give(hearthside, 'paste', 100)
  await expect(images()).toHaveCount(3)
  await expect(hearthside.page.getByRole('alert')).toBeHidden()
  await images().last().getByRole('button', { name: 'Remove image' }).click()

  await hearthside.restart()
  await expect(images()).toHaveCount(2)
  // The next one takes its place, bin and all.
  await doubleClick(images().first().getByRole('button', { name: 'Remove image' }))
  await hearthside.page.waitForTimeout(500)
  await expect.poll(widths).toEqual([2_000])
  await box(hearthside).press('Enter')
  await expect(images()).toHaveCount(0)
  await expect(hearthside.transcript()).toContainText('[images: 1]')
  await hearthside.transcript().getByRole('button', { name: 'Enlarge image' }).click()
  const large = hearthside.page.getByRole('dialog', { name: 'Image' })
  await expect(large.locator('img')).toBeVisible()
  await hearthside.page.keyboard.press('Escape')
  await expect(large).toBeHidden()
})

test('Enter waits for a picture that is still being added', async ({ hearthside }) => {
  const adding = hearthside.page.getByText('Adding…')
  await hearthside.beforeAnswers(async () => {
    await give(hearthside, 'paste', 100)
    await expect(adding).toBeVisible()
    await box(hearthside).pressSequentially('what is this?')
    await box(hearthside).press('Enter')
    await expect(box(hearthside)).toHaveValue('what is this?')
  })
  await expect(hearthside.transcript()).toContainText('[images: 1]')
  await expect(box(hearthside)).toHaveValue('')

  // ⌘⏎ sends what is typed, whatever the menu marks.
  await box(hearthside).pressSequentially('see @READ')
  await expect(hearthside.page.getByRole('listbox', { name: 'Files' }).getByRole('option')).toHaveCount(1)
  await hearthside.beforeAnswers(async () => {
    await give(hearthside, 'paste', 100)
    await expect(adding).toBeVisible()
    await box(hearthside).press('Meta+Enter')
  })
  await expect(box(hearthside)).toHaveValue('')
  await expect(hearthside.transcript()).toContainText('see @READ')
  await expect(hearthside.page.getByRole('button', { name: 'Remove image' })).toHaveCount(0)

  // Whoever goes on typing isn't done.
  await hearthside.beforeAnswers(async () => {
    await give(hearthside, 'paste', 100)
    await expect(adding).toBeVisible()
    await box(hearthside).press('Enter')
    await box(hearthside).pressSequentially('and')
  })
  await expect(hearthside.page.getByRole('button', { name: 'Remove image' })).toBeVisible()
  await expect(box(hearthside)).toHaveValue('and')

  // Without one of its pictures the question may mean nothing.
  await hearthside.beforeAnswers(async () => {
    await box(hearthside).evaluate(async (element) => {
      const data = new DataTransfer()
      const canvas = new OffscreenCanvas(9, 9)
      canvas.getContext('2d')
      const good = await canvas.convertToBlob({ type: 'image/png' })
      for (const part of [good, 'broken']) data.items.add(new File([part], 'a.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
    })
    await expect(adding).toBeVisible()
    await box(hearthside).press('Enter')
  })
  await expect(hearthside.page.getByRole('alert')).toContainText('could not be read')
  await expect(hearthside.page.getByRole('button', { name: 'Remove image' })).toHaveCount(2)
  await expect(box(hearthside)).toHaveValue('and')
})

test('what is sent or added doesn’t wait for GitHub, nor fail with it', async ({ hearthside }) => {
  const gitHub = new FakeGh(join(hearthside.home, 'bin'))
  hearthside.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git')
  const mine = { number: 12, title: 'Add a basket', isDraft: false, author: { login: 'ana' }, commits: checksOf([]) }
  gitHub.set({ pullRequests: [rawPullRequest()], inbox: { toReview: [], mine: [mine], assigned: [] } })
  await hearthside.app.close()
  await hearthside.launch({ PATH: gitHub.path })
  const { page } = hearthside
  await expect(box(hearthside)).toBeFocused()
  await page.keyboard.press('Meta+Shift+p')
  const review = page.getByRole('dialog').getByRole('button', { name: 'Review in a new chat' })
  await expect(review).toBeVisible()
  const go = join(hearthside.home, 'go')
  gitHub.set({ waitsFor: go, fail: { code: 1, stderr: 'error connecting to api.github.com' } })
  await review.click()
  await page.keyboard.press('Escape')

  await give(hearthside, 'paste', 100)
  await expect(button(hearthside, 'Remove image')).toBeVisible()
  await hearthside.send('Fix the price')
  await expect(hearthside.transcript()).toContainText('Echo: Fix the price')
  await expect(page.getByRole('alert')).toBeHidden()
  writeFileSync(go, '')
  await expect(page.getByRole('alert')).toContainText('GitHub')
  await expect(box(hearthside)).toHaveValue('')
  await expect(button(hearthside, 'Remove image')).toBeHidden()
})

test('a tall picture comes in parts that can be read', async ({ hearthside }) => {
  const images = () => hearthside.page.getByRole('list', { name: 'Images' }).locator('img')
  const sizes = () =>
    images().evaluateAll((all) =>
      (all as Array<HTMLImageElement>).map(({ naturalHeight, naturalWidth }) => [naturalWidth, naturalHeight]),
    )
  const hint = hearthside.page.getByText('its text may not be readable')
  await give(hearthside, 'paste', 1_200, 'image/png', 9_000)
  await expect.poll(sizes).toEqual(Array(5).fill([1_200, 1_880]))
  await expect(hint).toBeHidden()
  for (let left = 5; left > 0; left--) {
    await expect(images()).toHaveCount(left)
    await hearthside.page.getByRole('button', { name: 'Remove image' }).first().click()
  }
  await give(hearthside, 'paste', 9_000, 'image/png', 300)
  await expect.poll(sizes).toEqual([[2_000, 67]])
  await expect(hint).toBeVisible()
  await hearthside.page.getByRole('button', { name: 'Remove image' }).click()
  await expect(hint).toBeHidden()
})

test('a wide picture is shown whole, in the box and in the chat', async ({ hearthside }) => {
  await give(hearthside, 'paste', 420, 'image/png', 140)
  const picture = hearthside.page.getByRole('button', { name: 'Enlarge image' }).locator('img')
  await expect(picture).toHaveCSS('object-fit', 'contain')
  await box(hearthside).press('Enter')
  await expect(hearthside.transcript().locator('img')).toHaveCSS('object-fit', 'contain')
})

test('see what a tool returned', async ({ hearthside }) => {
  const log = hearthside.transcript()
  await hearthside.send('screenshot please')
  await expect(log).toContainText('I saw it.')
  await log.getByText('web · screenshot').click()
  const picture = log.getByRole('button', { name: 'Enlarge image' })
  await expect(picture.locator('img')).toHaveJSProperty('naturalWidth', 1)
  await picture.click()
  await expect(hearthside.page.getByRole('dialog', { name: 'Image' }).locator('img')).toBeVisible()
})

test('the last picture shows on the line of its steps, and leads to the others of the turn', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send('screenshot 1')
  await expect(log).toContainText('I saw it.')
  await hearthside.send('screenshot 3')
  const line = log.locator('summary', { hasText: '3' })
  const picture = line.getByRole('button', { name: 'Enlarge image' })
  await expect(picture).toHaveCount(1)
  const { height, width } = (await picture.locator('img').boundingBox()) ?? { height: 0, width: 0 }
  expect([height, width <= 72]).toEqual([40, true])

  const dialog = page.getByRole('dialog', { name: 'Image' })
  const place = dialog.getByRole('status')
  // By key and by click. Neither opens the line, nor does closing it again.
  for (const [open, close] of [
    [() => picture.click(), () => dialog.getByRole('button', { name: 'Close' }).click()],
    [() => picture.press('Enter'), () => page.keyboard.press('Enter')],
    [() => picture.press('Space'), () => page.keyboard.press('Escape')],
  ] as const) {
    await open()
    await expect(place).toHaveText(/3 of 3/)
    await close()
    await expect(dialog).toHaveCount(0)
    await expect(line.locator('..')).not.toHaveAttribute('open')
  }
  await picture.click()
  const image = dialog.locator('img')
  const before = await image.boundingBox()
  await page.keyboard.press('ArrowRight')
  await expect(place).toHaveText(/3 of 3/)
  await page.keyboard.press('ArrowLeft')
  await expect(place).toHaveText(/2 of 3/)
  expect(await image.boundingBox()).toEqual(before)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(place).toHaveText(/1 of 3/)
  await page.keyboard.press('Escape')

  // One alone has it too. Opened, a line shows what is in it instead.
  await log.locator('summary', { hasText: 'screenshot' }).getByRole('button', { name: 'Enlarge image' }).click()
  await expect(dialog.locator('img')).toBeVisible()
  await expect(place).toHaveCount(0)
  await page.keyboard.press('Escape')
  await line.click({ position: { x: 20, y: 20 } })
  await expect(line.locator('..')).toHaveAttribute('open')
  await expect(picture).toHaveCount(0)
  await line.click({ position: { x: 20, y: 10 } })
  await expect(picture).toHaveCount(1)

  // Without a frame once they are deleted.
  rmSync(join(hearthside.home, 'data', 'images'), { recursive: true })
  await page.reload()
  await expect(log.getByText('I saw it.')).toHaveCount(2)
  await expect(log.locator('summary')).toHaveCount(2)
  await expect(log.locator('summary span.h-10')).toHaveCount(0)
  await expect(log.getByRole('button', { name: 'Enlarge image' })).toHaveCount(0)
})

test('an enlarged picture stays when the agent takes another one', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const dialog = page.getByRole('dialog', { name: 'Image' })
  // Its step is alone at first, and then one of several.
  for (const [message, seen] of [
    ['screenshot 2 later', 1],
    ['screenshot 3 later', 2],
  ] as const) {
    await hearthside.send(message)
    const picture = log.getByRole('button', { name: 'Enlarge image' }).last()
    await expect(log.locator('summary').last()).toContainText(seen === 1 ? 'screenshot' : `${seen}`)
    await picture.click()
    await expect(dialog).toBeVisible()
    writeFileSync(join(hearthside.home, 'go-on'), '')
    await expect(log.getByText('I saw it.')).toHaveCount(seen)
    await expect(log.locator('summary').last()).toContainText(`${seen + 1}`)
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  }
})

test('a click beside a dialog closes it, and does nothing to what is behind', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('screenshot please')
  await hearthside.transcript().getByText('web · screenshot').click()
  const behind = await hearthside.sidebar().getByRole('button', { name: 'New chat in' }).boundingBox()
  if (!behind) throw new Error('The button behind was not found.')
  for (const [open, name] of [
    [() => hearthside.transcript().getByRole('button', { name: 'Enlarge image' }).click(), 'Image'],
    [() => page.keyboard.press('Meta+k'), 'Commands and chats'],
  ] as const) {
    await open()
    const dialog = page.getByRole('dialog', { name })
    await expect(dialog).toBeVisible()
    await page.mouse.click(behind.x + behind.width / 2, behind.y + behind.height / 2)
    await expect(dialog).toHaveCount(0)
    // A new chat would have none.
    await expect(hearthside.transcript()).toContainText('I saw it.')
  }
})

/** Drops or pastes files of the disk. Only files that were chosen know where they are, as those from Finder do. */
const giveFiles = async ({ page }: Hearthside, how: 'paste' | 'drop', paths: ReadonlyArray<string>, text = '') => {
  await page.evaluate(() => {
    const files = document.createElement('input')
    files.type = 'file'
    files.multiple = true
    files.id = 'given'
    document.body.append(files)
  })
  await page.locator('#given').setInputFiles([...paths])
  await box({ page } as Hearthside).evaluate(
    (element, { how, text }) => {
      const data = new DataTransfer()
      if (text) data.items.add(text, 'text/plain')
      const given = document.querySelector<HTMLInputElement>('#given')
      for (const file of given?.files ?? []) data.items.add(file)
      given?.remove()
      const options = { bubbles: true, cancelable: true }
      element.dispatchEvent(
        how === 'paste'
          ? new ClipboardEvent('paste', { ...options, clipboardData: data })
          : new DragEvent('drop', { ...options, dataTransfer: data }),
      )
    },
    { how, text },
  )
}

test('drop files to name them', async ({ hearthside }) => {
  hearthside.write('src/price.ts', '')
  writeFileSync(join(hearthside.home, 'the log.txt'), '')
  await box(hearthside).fill('see now')
  await box(hearthside).evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(3, 3))
  await giveFiles(hearthside, 'drop', [join(hearthside.project, 'src/price.ts'), join(hearthside.home, 'the log.txt')])
  await expect(box(hearthside)).toHaveValue(`see src/price.ts "${join(hearthside.home, 'the log.txt')}" now`)
  await expect(box(hearthside)).toBeFocused()
})

test('files copied in Finder, and pictures that can’t be added, become paths too', async ({ hearthside }) => {
  hearthside.write('a.pdf', '')
  hearthside.write('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>')
  hearthside.write('photo.heic', 'x')
  hearthside.write('huge.png', 'x'.repeat(10 * 1024 * 1024 + 1))
  const at = (name: string) => join(hearthside.project, name)
  await giveFiles(hearthside, 'paste', [at('a.pdf')], 'a.pdf')
  await expect(box(hearthside)).toHaveValue('a.pdf ')
  await box(hearthside).fill('')
  await giveFiles(hearthside, 'paste', [at('photo.heic')], 'photo.heic')
  await expect(box(hearthside)).toHaveValue('photo.heic ')
  await box(hearthside).fill('')
  await giveFiles(hearthside, 'drop', [at('logo.svg'), at('huge.png')])
  await expect(box(hearthside)).toHaveValue('logo.svg huge.png ')
  await expect(hearthside.page.getByRole('alert')).toBeHidden()
  await expect(hearthside.page.getByRole('list', { name: 'Images' })).toBeHidden()
})

test('colour a diff in a reply that doesn’t say where it is', async ({ hearthside }) => {
  await hearthside.send('a diff\n\n```diff\n const a = 1\n-const b = 2\n+const b = 3\n```')
  const code = hearthside.transcript().locator('[data-item]').last().locator('pre')
  await expect(code.getByText('-const b = 2')).toHaveClass(/text-bad/)
  await expect(code.getByText('+const b = 3')).toHaveClass(/text-good/)
  await expect(code.getByText('const a = 1')).not.toHaveClass(/text-/)
})

test('read what the agent did', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const copied = () => hearthside.app.evaluate(({ clipboard }) => clipboard.readText())
  await hearthside.send('some code\n\n```ts\nconst price = "10" // euro\n```\n\nand a **bold** `word`.')
  await expect(log).toContainText('Echo: some code')
  const reply = log.locator('[data-item]').last()
  await expect(reply.locator('.tok-keyword')).toHaveText('const')
  await reply.getByRole('button', { name: 'Copy code' }).click()
  await expect(reply.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await copied()).toBe('const price = "10" // euro')
  expect(await hearthside.app.evaluate(() => (globalThis as { copiedHtml?: string | null }).copiedHtml)).toBeNull()
  await log.getByRole('button', { name: 'Copy text' }).last().click()
  await expect.poll(copied).toContain('Echo: some code')
  await reply.getByText('and a bold').hover()
  await expect(log.locator('time').last()).toHaveCSS('opacity', '1')
  await expect(log.locator('time').last()).toHaveText(/\d+:\d\d/)

  await hearthside.send('work please')
  const folded = log.getByText('Ran 1 command, read 1 file')
  await expect(folded).toBeVisible()
  await expect(log.getByText('make lint')).toBeVisible()
  await expect(log.getByText('make test')).toBeVisible()
  await expect(log.getByText('Read src/price.ts')).toBeHidden()
  await folded.click()
  await expect(log.getByText('Read src/price.ts')).toBeVisible()
  // What is in it opens and closes by itself.
  const read = log.getByText('Read src/price.ts')
  await read.click()
  await expect(log.getByText('the hidden needle')).toBeVisible()
  await read.click()
  await expect(log.getByText('the hidden needle')).toBeHidden()
  await page.waitForTimeout(200)
  await expect(read).toBeVisible()
  await folded.click()
  await log.getByText('Changed src/price.ts').click()
  await expect(log.locator('.text-good', { hasText: '+  cents / 100' })).toBeVisible()
  await expect(log.locator('.text-bad', { hasText: '-  cents / 10' })).toBeVisible()

  // Above the message box for as long as the turn runs, and in the transcript after that.
  const plans = page.getByText('2 of 3:')
  await expect(plans).toHaveCount(1)
  await plans.click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Run the tests' }).last()).toBeVisible()
  await button(hearthside, 'Stop').click()
  await expect(log.getByText('2 of 3:')).toBeVisible()
  await expect(plans).toHaveCount(1)

  await page.keyboard.press('Meta+f')
  const find = page.getByRole('textbox', { name: 'Find in chat' })
  await expect(find).toBeFocused()
  await find.fill('hidden needle')
  await expect(page.getByRole('search')).toContainText('1 of 1')
  await expect(log.getByText('the hidden needle')).toBeInViewport()
  const marked = () => page.evaluate(() => [...(CSS.highlights.get('find-now') ?? [])].map(String))
  expect(await marked()).toEqual(['hidden needle'])
  // The command is there twice, on the closed line and above its output.
  await find.fill('make')
  await expect(page.getByRole('search')).toContainText('3 of 3')
  await find.press('Enter')
  await expect(page.getByRole('search')).toContainText('2 of 3')
  const context = () =>
    page.evaluate(() =>
      [...(CSS.highlights.get('find-now') ?? [])].map(({ endContainer }) => String(endContainer.textContent)),
    )
  await expect.poll(async () => (await context())[0]).toMatch(/^\$ make lint/)
  await find.fill('a bold word')
  // In the message and in its echo.
  await expect(page.getByRole('search')).toContainText('2 of 2')
  await find.press('Enter')
  await expect(page.getByRole('search')).toContainText('1 of 2')
  await find.press('Shift+Enter')
  await expect(page.getByRole('search')).toContainText('2 of 2')
  await find.press('Escape')
  await expect(find).toBeHidden()
  await expect(box(hearthside)).toBeFocused()
})

test('what is open stays open when more joins it', async ({ hearthside }) => {
  const log = hearthside.transcript()
  const output = (text: string) => log.locator('pre', { hasText: text })
  const run = async (text = 'approve another') => {
    await hearthside.send(text)
    await expect(button(hearthside, 'Allow once')).toBeVisible()
  }
  const joined = log.getByText('Ran 2 commands')
  await run()
  await log.getByText('ls', { exact: true }).click()
  await expect(output('README.md')).toBeVisible()
  await button(hearthside, 'Allow once').click()
  await expect(joined).toBeVisible()
  await expect(output('README.md')).toBeVisible()
  await expect(output('ok')).toHaveCount(0)

  // Closed, it is no different from others.
  await joined.click()
  await expect(output('README.md')).toHaveCount(0)
  await joined.click()
  await expect(log.getByText('ls', { exact: true })).toBeVisible()
  await expect(output('README.md')).toHaveCount(0)
  await joined.click()

  // One that still runs.
  await run('approve its network')
  await log.locator('summary', { hasText: 'make test' }).click()
  await button(hearthside, 'Allow once').click()
  await expect(joined).toHaveCount(2)
  await expect(output('ok')).toBeVisible()
  await expect(output('README.md')).toHaveCount(0)

  await run()
  await button(hearthside, 'Allow once').click()
  await expect(joined).toHaveCount(3)
  await expect(log.locator('pre')).toHaveCount(1)
})

test('still follow the agent after finding something at the end', async ({ hearthside }) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.page.keyboard.press('Meta+f')
  await hearthside.page.keyboard.type('hello')
  await expect(hearthside.page.getByRole('search')).toContainText('2 of 2')
  await hearthside.page.keyboard.press('Escape')
  await expect(hearthside.page.getByRole('search')).toBeHidden()
  await expect(button(hearthside, 'Jump to latest')).toBeHidden()
})

test('a step to another match holds after a slip of the finger', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await page.keyboard.press('Meta+f')
  await page.keyboard.type('hello')
  const search = page.getByRole('search')
  await expect(search).toContainText('2 of 2')
  // In the page, as it has to be quicker than the wait for the last key.
  await page.evaluate(async () => {
    const rendered = () => new Promise((resolve) => setTimeout(resolve))
    document.execCommand('insertText', false, 'x')
    await rendered()
    document.execCommand('delete')
    await rendered()
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await expect(search).toContainText('1 of 2')
  await page.waitForTimeout(300)
  await expect(page.getByRole('textbox', { name: 'Find in chat' })).toHaveValue('hello')
  await expect(search).toContainText('1 of 2')
})

/** Puts 5,000 items in the open chat, and starts the app again. */
const fill = async (hearthside: Hearthside) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const [thread] = db.prepare('SELECT id FROM threads').all()
  const add = db.prepare('INSERT INTO items (threadId, id, json) VALUES (?, ?, ?)')
  const contents: ReadonlyArray<(n: number) => ItemContent> = [
    (n) => ({ _tag: 'UserMessage', text: `question ${n}` }),
    (n) => ({ _tag: 'Command', command: `make ${n}`, output: 'line\n'.repeat(200) }),
    (n) => ({ _tag: 'Tool', name: `Read /file-${n}`, input: '{}', output: 'text\n'.repeat(200) }),
    (n) => ({
      _tag: 'AgentMessage',
      text: `# Answer ${n}\n\n${'Some *longer* text with `code`. '.repeat(20)}\n\n- a\n- b\n\n\`\`\`ts\nconst n = ${n}\n\`\`\``,
    }),
  ]
  db.exec('BEGIN')
  for (let n = 0; n < 5_000; n++) {
    const id = randomUUID()
    const content = contents[n % 4]?.(n)
    add.run(thread?.id ?? null, id, JSON.stringify({ id, status: 'completed', content } as unknown as Item))
  }
  db.exec('COMMIT')
  db.close()
  await hearthside.launch()
}

test('what the app says about an empty file is not found in the chat', async ({ hearthside }) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const id = randomUUID()
  const changes = [
    { path: 'a.txt', kind: 'add', diff: '' },
    { path: 'b.ts', kind: 'add', diff: 'const empty = 1' },
  ]
  const json = JSON.stringify({ id, status: 'completed', content: { _tag: 'FileChange', changes } })
  db.prepare('INSERT INTO items (threadId, id, json) SELECT id, ?, ? FROM threads').run(id, json)
  db.close()
  await hearthside.launch()
  await expect(hearthside.transcript()).toContainText('Changed a.txt, b.ts')
  const { page } = hearthside
  await page.keyboard.press('Meta+f')
  await page.getByRole('textbox', { name: 'Find in chat' }).fill('empty')
  await expect(page.getByRole('search')).toContainText('1 of 1')
  await expect(hearthside.transcript()).toContainText('add a.txt (empty)')
  const marked = () =>
    page.evaluate(() => [...(CSS.highlights.get('find') ?? [])].map((it) => (it as Range).startContainer.textContent))
  await expect.poll(marked).toEqual(['+const empty = 1'])
})

test('open an unread chat at the start of its last reply', async ({ hearthside }) => {
  const titles = ['long', 'short', 'failing']
  for (const title of titles) {
    await hearthside.send(title)
    await expect(hearthside.transcript()).toContainText(`Echo: ${title}`)
    await hearthside.newThread()
  }
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const add = (title: string, status: Item['status'], content: ItemContent) => {
    const id = randomUUID()
    const thread = db.prepare('SELECT id FROM threads WHERE title = ?').get(title)
    const json = JSON.stringify({ id, status, content })
    db.prepare('INSERT INTO items (threadId, id, json) VALUES (?, ?, ?)').run(thread?.id ?? null, id, json)
  }
  const long = { _tag: 'AgentMessage', text: `First line.\n\n${'More.\n\n'.repeat(100)}Last line.` } as const
  for (const title of ['long', 'failing']) add(title, 'completed', long)
  add('failing', 'failed', { _tag: 'Check', command: 'pnpm test', output: 'no' })
  db.exec('UPDATE threads SET unread = 1')
  db.close()
  await hearthside.launch()

  const log = hearthside.transcript()
  const jump = button(hearthside, 'Jump to latest')
  const open = (title: string) =>
    hearthside
      .sidebar()
      .getByRole('button', { name: `Claude ${title}` })
      .click()
  await open('long')
  await expect(log.getByText('First line.')).toBeInViewport()
  await expect(jump).toBeVisible()
  await expect(log.getByText('Echo: long')).not.toBeInViewport()
  // Not read yet, so it stays there.
  await hearthside.sidebar().getByRole('button', { name: 'Claude New chat' }).click()
  await expect(log.getByText('First line.')).toBeHidden()
  await open('long')
  await expect(log.getByText('First line.')).toBeInViewport()
  await jump.click()
  await expect(log.getByText('Last line.')).toBeInViewport()

  await open('short')
  await expect(log.getByText('Echo: short')).toBeInViewport()
  await expect(jump).toBeHidden()
  await box(hearthside).fill('more\n'.repeat(80))
  await box(hearthside).press('Enter')
  await expect(jump).toBeHidden()

  // Read by now.
  await open('long')
  await expect(log.getByText('Last line.')).toBeInViewport()
  await expect(jump).toBeHidden()

  await open('failing')
  await expect(log.getByText('pnpm test')).toBeInViewport()
  await expect(jump).toBeHidden()
})

test('open a chat whose queue has run at the first reply that you missed', async ({ hearthside }) => {
  await hearthside.send('hold')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  for (const name of ['One', 'Two']) await hearthside.send(`${name} begins.\n\n${'More.\n\n'.repeat(100)}`)
  await expect(queue(hearthside)).toHaveCount(2)
  await hearthside.newThread()
  hearthside.goOn()
  const chat = hearthside.sidebar().getByRole('button', { name: 'Claude hold' })
  await expect(chat).toContainText('Unread')
  await chat.click()
  const log = hearthside.transcript()
  await expect(log.getByText('Done at last.')).toBeInViewport()
  await expect(log.getByText('Echo: Two begins.')).not.toBeInViewport()
  await button(hearthside, 'Jump to latest').click()
  await expect(log.getByText('Done at last.')).not.toBeInViewport()
})

test('open an unread chat at what is new, not where you were reading', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  await page.getByLabel('Check command').fill('until test -f go; do sleep 0.1; done; exit 1')
  await page.getByLabel('Check command').press('Enter')
  await hearthside.newThread()
  await hearthside.send(`long\n${'More.\n\n'.repeat(100)}Fix what your changes broke.`)
  const log = hearthside.transcript()
  const check = log.getByText('until test -f go')
  const jump = button(hearthside, 'Jump to latest')
  await jump.click()
  await expect(check).toBeInViewport()
  await log.hover()
  await page.mouse.wheel(0, -1_500)
  await expect(jump).toBeVisible()
  await expect(check).not.toBeInViewport()

  await hearthside.newThread()
  hearthside.write('go', '')
  const chat = hearthside.sidebar().getByRole('button', { name: 'Claude long' })
  await expect(chat).toContainText('Unread')
  await chat.click()
  await expect(check).toBeInViewport()
  await expect(jump).toBeHidden()
})

test('open an unread chat at its last reply once a panel no longer hides it', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  await hearthside.send('hold')
  await expect(button(hearthside, 'Stop')).toBeVisible()
  await hearthside.send(`First line.\n\n${'More.\n\n'.repeat(100)}Last line.`)
  await expect(queue(hearthside)).toHaveCount(1)
  await hearthside.newThread()
  hearthside.goOn()
  await expect(hearthside.sidebar().getByRole('button', { name: 'Claude hold' })).toContainText('Unread')
  await hearthside.panel('Files')
  await button(hearthside, 'Fill the window').click()
  await page.keyboard.press('Meta+[')
  await expect(page.getByText('Echo: First line.')).toBeAttached()
  await expect(log).toBeHidden()
  await button(hearthside, 'Close Files').click()
  await expect(log.getByText('Echo: First line.')).toBeInViewport()
  await expect(button(hearthside, 'Jump to latest')).toBeVisible()
})

test('a slow scroll up stays up while a reply is being written', async ({ hearthside }) => {
  const { page } = hearthside
  const log = hearthside.transcript()
  const jump = button(hearthside, 'Jump to latest')
  await hearthside.send(`long\n${'More.\n\n'.repeat(100)}`)
  await expect(log).toContainText('Echo: long')
  await jump.click()
  await expect(jump).toBeHidden()
  // More of a reply, line by line.
  await log.evaluate((log) => {
    setInterval(() => log.append(Object.assign(document.createElement('p'), { textContent: 'One more.' })), 150)
  })
  const lines = log.getByText('One more.')
  const growBy = async (more: number) => {
    const count = await lines.count()
    await expect.poll(() => lines.count()).toBeGreaterThanOrEqual(count + more)
  }
  const scroller = log.locator('xpath=..')
  const top = () => scroller.evaluate(({ scrollTop }) => scrollTop)
  const isAtEnd = () =>
    scroller.evaluate(({ clientHeight, scrollHeight, scrollTop }) => scrollHeight - scrollTop - clientHeight < 1)
  await growBy(3)
  await expect.poll(isAtEnd).toBe(true)

  await log.hover()
  for (let nudge = 0; nudge < 5; nudge++) {
    await page.mouse.wheel(0, -3)
    await page.waitForTimeout(100)
  }
  await expect(jump).toBeVisible()
  const before = await top()
  await growBy(5)
  expect(await top()).toBe(before)

  // Nearly at the end is enough on the way down. A line that comes at that moment takes it further away.
  await expect(async () => {
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 20
    })
    await expect(jump).toBeHidden({ timeout: 500 })
  }).toPass()
  await growBy(5)
  await expect.poll(isAtEnd).toBe(true)
})

test('come back to where you were reading', async ({ hearthside }) => {
  await fill(hearthside)
  const { page } = hearthside
  const log = hearthside.transcript()
  const jump = button(hearthside, 'Jump to latest')
  const chat = hearthside.sidebar().getByRole('button', { name: 'Claude hello' })
  const answer = (n: number) => log.getByText(`Answer ${n}`, { exact: true })
  /** Where it is, once it no longer moves. */
  const placeOf = async (n: number) => {
    let y = Number.NaN
    await expect
      .poll(async () => {
        const before = y
        await page.waitForTimeout(300)
        y = (await answer(n).boundingBox())?.y ?? Number.NaN
        return Math.abs(y - before) < 1
      })
      .toBe(true)
    return y
  }
  await expect(answer(4999)).toBeInViewport()
  await log.hover()
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, -1_000)
    await page.waitForTimeout(50)
  }
  await expect(jump).toBeVisible()
  await page.waitForTimeout(500)
  const n = await log.evaluate((log) => {
    const top = log.parentElement?.getBoundingClientRect().top ?? 0
    const seen = [...log.querySelectorAll('h1')].find((title) => title.getBoundingClientRect().top > top)
    return Number(seen?.textContent?.split(' ')[1])
  })
  expect(n).toBeLessThan(4_950)
  const before = await placeOf(n)

  await hearthside.newThread()
  await chat.click()
  expect(Math.abs((await placeOf(n)) - before)).toBeLessThan(3)
  await page.keyboard.press('Meta+,')
  await expect(log).toBeHidden()
  await page.keyboard.press('Meta+[')
  expect(Math.abs((await placeOf(n)) - before)).toBeLessThan(3)

  // From there on the user moves it.
  await log.hover()
  await page.mouse.wheel(0, 300)
  await expect.poll(async () => before - (await placeOf(n))).toBeGreaterThan(250)

  // What was searched for goes before it.
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('question 1000')
  await expect(page.getByRole('dialog').getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(log.getByText('question 1000', { exact: true })).toBeInViewport()

  // The end stays the end.
  await jump.click()
  await expect(answer(4999)).toBeInViewport()
  await hearthside.sidebar().getByRole('button', { name: 'Claude New chat' }).click()
  await chat.click()
  await expect(answer(4999)).toBeInViewport()
  await expect(jump).toBeHidden()

  // Also when a panel hides it as the user leaves.
  const other = hearthside.sidebar().getByRole('button', { name: 'Claude New chat' })
  await log.hover()
  await page.mouse.wheel(0, -3_000)
  await expect(jump).toBeVisible()
  await page.waitForTimeout(500)
  await other.click()
  await chat.click()
  await jump.click()
  await expect(answer(4999)).toBeInViewport()
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(900, 700))
  await hearthside.panel('Files')
  await expect(log).toBeHidden()
  await other.click()
  await chat.click()
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 800))
  await expect(answer(4999)).toBeInViewport()
  await expect(jump).toBeHidden()

  // Whatever waits for the user is at the end.
  await hearthside.send('approve this')
  await expect(button(hearthside, 'Allow once')).toBeInViewport()
  await log.hover()
  await page.mouse.wheel(0, -3_000)
  await expect(button(hearthside, 'Allow once')).not.toBeInViewport()
  await page.waitForTimeout(500)
  await other.click()
  await chat.click()
  await expect(button(hearthside, 'Allow once')).toBeInViewport()
})

test('go from one of your messages to the next', async ({ hearthside }) => {
  await fill(hearthside)
  const { page } = hearthside
  const log = hearthside.transcript()
  const question = (n: number) => log.getByText(`question ${n}`, { exact: true })
  const isAtTop = (n: number) =>
    expect
      .poll(async () => {
        const [message, area] = [await question(n).boundingBox(), await log.locator('..').boundingBox()]
        return message && area ? Math.abs(message.y - area.y) < 30 : false
      })
      .toBe(true)
  await box(hearthside).click()
  await expect(log.getByText('Answer 4999', { exact: true })).toBeInViewport()
  await expect(question(4_996)).toBeInViewport()
  // Faster than they are drawn, and far from the end. The newest is in sight already.
  for (let i = 0; i < 41; i++) await page.keyboard.press('Control+Meta+ArrowUp')
  await isAtTop(4_996 - 41 * 4)
  await page.keyboard.press('Control+Meta+ArrowDown')
  await isAtTop(4_996 - 40 * 4)
  await expect(box(hearthside)).toBeFocused()
  // From where the user is by then.
  await log.hover()
  await page.waitForTimeout(1_100)
  await page.mouse.wheel(0, 60)
  await page.waitForTimeout(200)
  await page.keyboard.press('Control+Meta+ArrowUp')
  await isAtTop(4_996 - 40 * 4)
  for (let i = 0; i < 40; i++) await page.keyboard.press('Control+Meta+ArrowDown')
  await expect(question(4_996)).toBeInViewport()
  await page.keyboard.press('Control+Meta+ArrowDown')
  await expect(button(hearthside, 'Jump to latest')).toBeHidden()
  await expect(log.getByText('Answer 4999', { exact: true })).toBeInViewport()
})

test('stay fast with 5,000 items', async ({ hearthside }) => {
  await fill(hearthside)
  const { page } = hearthside
  const log = hearthside.transcript()
  await page.getByRole('heading', { level: 1, name: 'hello' }).waitFor()
  const start = Date.now()
  await expect(log.getByText('Answer 4999', { exact: true })).toBeInViewport()
  const opened = Date.now() - start
  // Rows far from what is in sight are only as high as they will be.
  expect(await log.locator('.prose').count()).toBeLessThan(60)

  /** The longest the page was busy while something happened. Not the time between frames: a window that is covered only
   * gets one a second. */
  const longest = async (action: () => Promise<void>) => {
    const busy = await page.evaluateHandle(() => {
      const tasks = [0]
      const observer = new PerformanceObserver((list) => {
        for (const { duration } of list.getEntries()) tasks.push(duration)
      })
      observer.observe({ type: 'longtask' })
      return { observer, tasks }
    })
    await action()
    // The page hears of them a little later.
    await page.waitForTimeout(100)
    return busy.evaluate(({ observer, tasks }) => {
      observer.disconnect()
      return Math.round(Math.max(...tasks))
    })
  }
  const typing = await longest(() => box(hearthside).pressSequentially('hello again'))
  const sending = await longest(async () => {
    await box(hearthside).press('Enter')
    await expect(log).toContainText('echo: hello again')
  })
  const scrolling = await longest(async () => {
    await log.hover()
    for (let i = 0; i < 20; i++) {
      await page.mouse.wheel(0, -1_500)
      await page.waitForTimeout(30)
    }
  })
  const jump = button(hearthside, 'Jump to latest')
  await expect(jump).toBeVisible()
  const finding = await longest(async () => {
    await page.keyboard.press('Meta+f')
    await page.keyboard.type('question 40')
    await expect(page.getByRole('search')).toContainText('29 of 29')
    // To the oldest, far from the end.
    for (let i = 0; i < 28; i++) await page.keyboard.press('Enter')
    await expect(log.getByText('question 40', { exact: true })).toBeInViewport()
  })
  await page.keyboard.press('Escape')
  await jump.click()
  await expect(log.getByText(/echo: hello again/)).toBeInViewport()
  await expect(jump).toBeHidden()
  // Generous, as other tests run at the same time.
  expect(opened).toBeLessThan(3_000)
  for (const gap of [typing, sending, scrolling, finding]) expect(gap).toBeLessThan(500)
})

test('a chat stays in line with the message box when it gets a scroll bar', async ({ hearthside }) => {
  const { app, page } = hearthside
  const log = hearthside.transcript()
  const edges = async (part: Locator) => {
    const box = await part.boundingBox()
    return box && [box.x, box.x + box.width]
  }
  const composer = box(hearthside).locator('xpath=ancestor::div[contains(@class, "max-w-3xl")]')
  const row = log.locator('[data-key]').last()
  const inLine = async () => {
    const [left = 0, right = 0] = (await edges(composer)) ?? []
    expect(await edges(row)).toEqual([left + 20, right - 20])
  }
  const long = 'word '.repeat(2_000)
  for (const width of [1440, 640]) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 700), width)
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    await page.keyboard.press('Meta+n')
    await expect(log).not.toContainText('Echo')
    await hearthside.send('short')
    await expect(log).toContainText('Echo: short')
    await inLine()
    await hearthside.send(long)
    await expect(log).toContainText('Echo: word')
    await inLine()
    // Nor does it scroll sideways.
    expect(await log.evaluate(({ parentElement: it }) => it && it.scrollWidth - it.clientWidth)).toBe(0)
  }
})

test('see when the chosen model or effort is no longer offered, until another one is picked', async ({
  hearthside,
}) => {
  await hearthside.app.close()
  const choose = (settings: object) => {
    const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
    db.prepare('UPDATE threads SET settings = ?').run(JSON.stringify({ speed: null, ultracode: null, ...settings }))
    db.close()
  }
  choose({ model: 'opus', effort: 'xhigh' })
  await hearthside.launch()
  const effort = hearthside.page.getByRole('combobox', { name: 'Effort' })
  await expect(effort.locator('option:checked')).toHaveText('xhigh (not offered)')
  await effort.selectOption('max')
  await expect(effort).not.toContainText('not offered')
  await hearthside.app.close()
  const model = 'hf.co/bartowski/Qwen2.5-Coder-14B-Instruct-GGUF:Q4_K_M'
  choose({ model, effort: 'max' })
  await hearthside.launch()
  const picker = hearthside.page.getByRole('button', { name: `Model: ${model} (not offered)` })
  // The name is cut off, these words must not be.
  const isCut = (element: Element) => element.scrollWidth > element.clientWidth
  expect(await picker.getByText(model).evaluate(isCut)).toBe(true)
  expect(await picker.getByText('not offered').evaluate(isCut)).toBe(false)
})

test('what is typed before a new chat is there goes into it, not into the one before', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('one')
  await expect(hearthside.transcript()).toContainText('Echo: one')
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+n')
    await page.keyboard.type('Fix the ')
    await page.keyboard.press('Enter')
  })
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue('Fix the ')
  await expect(message).toBeFocused()
  await page.keyboard.type('total')
  await expect(message).toHaveValue('Fix the total')
  await hearthside.sidebar().getByText('one', { exact: true }).click()
  await expect(message).toHaveValue('')
  await expect(hearthside.transcript()).not.toContainText('Fix the')
})

test('a new chat right after a first message is another one', async ({ hearthside }) => {
  const { page } = hearthside
  const heading = page.getByRole('heading', { level: 1 })
  await hearthside.beforeAnswers(async () => {
    await hearthside.send('one')
    await page.keyboard.press('Meta+n')
    await page.keyboard.type('two')
  })
  await expect(hearthside.sidebar().getByText('one', { exact: true })).toBeVisible()
  await expect(heading).toHaveText('New chat')
  await expect(box(hearthside)).toHaveValue('two')
  await box(hearthside).press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: two')
  await expect(hearthside.transcript()).not.toContainText('one')

  // One whose message could not be sent has it back, and is in use too.
  await hearthside.newThread()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON threads BEGIN SELECT RAISE(FAIL, 'odd'); END")
  await hearthside.send('three')
  await expect(page.getByRole('alert')).toContainText('odd')
  await expect(box(hearthside)).toHaveValue('three')
  db.exec('DROP TRIGGER broken')
  db.close()
  await page.keyboard.press('Meta+n')
  await expect(box(hearthside)).toHaveValue('')
  await expect(hearthside.sidebar().getByRole('button', { name: /^Claude New chat/ })).toHaveCount(2)
})

test('after a crash, what you typed is there and what you sent is not', async ({ hearthside }) => {
  await box(hearthside).fill('sent')
  // Chromium writes the first change by itself after 5 seconds, and what follows up to a minute later.
  await hearthside.page.waitForTimeout(8_000)
  await box(hearthside).press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: sent')
  await hearthside.newThread()
  await box(hearthside).fill('typed')
  // The window asks for it a second later. By itself it would take longer than this waits.
  const storage = join(hearthside.home, 'data', 'Local Storage', 'leveldb')
  const isOnDisk = () =>
    readdirSync(storage).some((name) => name.endsWith('.log') && readFileSync(join(storage, name)).includes('typed'))
  await expect.poll(isOnDisk).toBe(true)

  await hearthside.crash()
  await expect(box(hearthside)).toHaveValue('typed')
  await hearthside.sidebar().getByRole('button', { name: 'Claude sent' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: sent')
  await expect(box(hearthside)).toHaveValue('')
})

test('go on with an unsent message where it ended, and below what was passed on to it', async ({ hearthside }) => {
  const { page } = hearthside
  const chat = (name: string) => hearthside.sidebar().getByText(name, { exact: true })
  await hearthside.send('say Use a map.')
  await expect(hearthside.transcript()).toContainText('Use a map.')
  await hearthside.send('/rename one')
  await hearthside.newThread()
  await hearthside.send('/rename other')
  await box(hearthside).fill(`${'line\n'.repeat(30)}Only do`)
  await chat('one').click()
  await expect(box(hearthside)).toHaveValue('')
  await chat('other').click()
  await expect(box(hearthside)).toBeFocused()
  // As far down as it goes, so that the cursor is in sight.
  expect(await box(hearthside).evaluate((it) => it.scrollHeight - it.scrollTop - it.clientHeight)).toBeLessThan(2)
  await page.keyboard.type(' the test')
  await expect(box(hearthside)).toHaveValue(/line\nOnly do the test$/)

  await box(hearthside).fill('Look')
  await chat('one').click()
  await page.getByRole('button', { name: 'Pass on to another chat' }).click()
  await page.getByRole('dialog', { name: 'Pass on to' }).getByRole('option', { name: 'other' }).click()
  await expect(box(hearthside)).toBeFocused()
  await page.keyboard.type('Is that right?')
  await expect(box(hearthside)).toHaveValue(
    /^Look\n\nFrom the chat “.*”:\n[\s\S]*Use a map\.[\s\S]*\n\nIs that right\?$/,
  )
})

test('sends a list one line at a time, and shows how far it is', async ({ hearthside }) => {
  const oneByOne = hearthside.page.getByRole('button', { name: /one by one$/ })
  await box(hearthside).fill('- [x] zero\n- one')
  await expect(oneByOne).toBeHidden()
  await box(hearthside).fill('- [x] zero\n- one\n- wait\n- three')
  await expect(oneByOne).toHaveText('Queue 3 one by one')
  await oneByOne.click()
  await expect(box(hearthside)).toHaveValue('')
  await expect(queue(hearthside)).toHaveText(['1 of 3 done', 'Done:one', 'Now:wait', 'three'])
  await expect(hearthside.transcript()).toContainText('Echo: one')

  // The rest waits for the user.
  await button(hearthside, 'Stop').click()
  await expect(queue(hearthside)).toHaveText(['1 of 3 done', 'Done:one', 'Not done:wait', /^three/])
  await button(hearthside, 'Send queued').click()
  await expect(queue(hearthside)).toHaveText(['2 of 3 done', 'Done:one', 'Not done:wait', 'Done:three'])

  await hearthside.send('thanks')
  await expect(hearthside.transcript()).toContainText('Echo: thanks')
  await expect(queue(hearthside)).toHaveCount(0)
})
