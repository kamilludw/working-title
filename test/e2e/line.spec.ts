import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Hearthside, test } from './harness.ts'

test.beforeEach(({ hearthside }) => {
  // Without startup files, zsh asks what to do about that.
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
})

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const running = ({ page }: Hearthside) => page.getByRole('list', { name: 'Your commands' }).getByRole('listitem')
const panel = ({ page }: Hearthside) => page.getByRole('region', { name: 'Terminal', exact: true })
const screen = ({ page }: Hearthside) => page.locator('.xterm-rows')

test('run a command from the message box, and the agent hears how it ended', async ({ hearthside }) => {
  const { page } = hearthside
  await box(hearthside).fill('! echo keep going; echo @types; false')
  await expect(box(hearthside)).toHaveCSS('font-family', /mono/i)
  await expect(page.getByRole('switch', { name: /Keep going/ })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled()
  await page.keyboard.press('Enter')
  await expect(box(hearthside)).toHaveValue('')
  const line = hearthside.transcript().locator('summary', { hasText: 'You ran' })
  await expect(line).toContainText('echo keep going; echo @types; false')
  await expect(line).toContainText('failed')
  await expect(hearthside.transcript()).toContainText('Echo: I ran this in a terminal of this chat')
  await expect(running(hearthside)).toHaveCount(0)
  await expect(panel(hearthside)).toBeHidden()
  await line.click()
  await expect(hearthside.transcript().locator('details pre')).toContainText('keep going\n@types')
  await box(hearthside).press('Meta+ArrowUp')
  await expect(box(hearthside)).toHaveValue('! echo keep going; echo @types; false')

  await hearthside.send(' ! not a command')
  await expect(hearthside.transcript()).toContainText('Echo:  ! not a command')
})

test('a command that waits for the user opens its terminal, which goes when it ends', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('! printf "Secret: "; read -rs it; echo; echo "$it" | wc -c; echo letters')
  await expect(running(hearthside)).toContainText('printf')
  await expect(screen(hearthside)).toContainText('Secret:')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.type('hunter2')
  await page.keyboard.press('Enter')
  await expect(panel(hearthside)).toBeHidden()
  await expect(box(hearthside)).toBeFocused()
  await expect(hearthside.transcript()).toContainText(/ 8\s+letters/)
  await expect(hearthside.transcript()).not.toContainText('hunter2')

  // What is typed next in the message box mustn't go to it.
  await hearthside.send('! printf "Again: "; sleep 2; read -r it')
  await page.keyboard.type('next')
  await expect(screen(hearthside)).toContainText('Again:')
  await page.keyboard.type(' thing')
  await expect(box(hearthside)).toHaveValue('next thing')
  await running(hearthside).getByRole('button', { name: /^Stop/ }).click()
  await expect(running(hearthside)).toHaveCount(0)
  await expect(panel(hearthside)).toBeHidden()
  await expect(hearthside.transcript().locator('summary', { hasText: 'You ran' })).toHaveCount(1)
})

test('a command ends in its own tab, and the one before is there again', async ({ hearthside }) => {
  const { page } = hearthside
  const tabs = page.getByRole('tab')
  await page.keyboard.press('Meta+Shift+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await page.keyboard.press('Meta+Shift+j')
  await expect(tabs).toHaveCount(2)
  await expect(screen(hearthside)).toContainText('shop $')
  await tabs.first().click()
  await box(hearthside).click()
  await hearthside.send('! echo ready; read -r it')
  await expect(tabs).toHaveCount(3)
  await expect(screen(hearthside)).toContainText('ready')
  await page.keyboard.press('Enter')
  await expect(tabs).toHaveCount(2)
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  await expect(box(hearthside)).toBeFocused()
})

test('a click on a command in a reply only puts it in the message box, and the draft comes back', async ({
  hearthside,
}) => {
  const { page } = hearthside
  await hearthside.send('say Run `! touch ran-it` or `!echo two`, not `!important`, `!isReady && x` or `ls`')
  const reply = hearthside.transcript().locator('.prose')
  const link = reply.getByRole('button', { name: '! touch ran-it' })
  await expect(link).toBeVisible()
  await expect(reply.getByRole('button')).toHaveCount(2)
  await box(hearthside).fill('my draft')
  await link.click()
  await expect(box(hearthside)).toHaveValue('! touch ran-it')
  await expect(box(hearthside)).toBeFocused()
  await expect(running(hearthside)).toHaveCount(0)
  await reply.getByRole('button', { name: '! echo two' }).click()
  await expect(box(hearthside)).toHaveValue('! echo two')
  await expect(hearthside.transcript().locator('summary', { hasText: 'You ran' })).toHaveCount(0)
  expect(hearthside.git('status', '--porcelain')).toBe('')
  await page.keyboard.press('Enter')
  await expect(box(hearthside)).toHaveValue('my draft')
  await expect(hearthside.transcript().locator('summary', { hasText: 'You ran' })).toHaveCount(1)

  // What the user typed is kept as well, also when it is a command.
  await box(hearthside).fill('! echo mine')
  await link.click()
  await expect(box(hearthside)).toHaveValue('! touch ran-it')
  await box(hearthside).fill('')
  await expect(box(hearthside)).toHaveValue('! echo mine')
})

test('a command doesn’t run while the worktree of its chat is being made', async ({ hearthside }) => {
  const { page } = hearthside
  await page.getByRole('navigation').getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Setup')
  await page.getByLabel('Setup command').fill('while :; do sleep 0.1; done')
  await page.keyboard.press('Enter')
  await page.getByRole('navigation').getByText('New chat', { exact: true }).click()
  await page.getByRole('button', { name: /^Works in/ }).click()
  await page.getByRole('button', { name: 'New worktree…' }).click()
  await page.keyboard.type('two')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main').getByRole('status')).toContainText('Setting up')
  await hearthside.send('! touch ran-it')
  await expect(page.getByRole('alert')).toContainText('worktree is still being made')
  await expect(box(hearthside)).toHaveValue('! touch ran-it')
  expect(hearthside.git('status', '--porcelain')).toBe('')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Works in/ })).toHaveText('two')
})

test('a chat in which a command runs is no empty one to go back to', async ({ hearthside }) => {
  const { page } = hearthside
  const chats = hearthside.sidebar().getByText('New chat', { exact: true })
  await expect(chats).toHaveCount(1)
  // At once: the app doesn't know yet that it runs.
  await hearthside.send('! read -r it')
  await page.keyboard.press('Meta+n')
  await expect(chats).toHaveCount(2)
  await expect(running(hearthside)).toHaveCount(0)

  await box(hearthside).fill('draft')
  await page.reload()
  await expect(box(hearthside)).toHaveValue('draft')
  await expect(async () => {
    await chats.last().click()
    await expect(running(hearthside)).toHaveCount(1, { timeout: 1_000 })
  }).toPass()
  await page.keyboard.press('Meta+n')
  await expect(chats).toHaveCount(3)
})

test('how a command ended waits in the queue while the agent works, and after Stop', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hold on')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await hearthside.send('! echo hi')
  const queue = page.getByRole('list', { name: 'Queue' }).getByRole('listitem')
  await expect(queue).toContainText('You ran echo hi')
  await expect(queue.getByRole('button', { name: 'Edit queued' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(queue.getByRole('button', { name: 'Send queued' })).toBeVisible()
  await box(hearthside).press('Meta+ArrowUp')
  await expect(box(hearthside)).toHaveValue('! echo hi')
  await expect(queue).toHaveCount(1)
  await queue.getByRole('button', { name: 'Send queued' }).click()
  await expect(hearthside.transcript()).toContainText('Echo: I ran this in a terminal of this chat')
})

test('a command in the message box is neither a reason to decline nor part of a queued message', async ({
  hearthside,
}) => {
  const { page } = hearthside
  const why = page.getByRole('button', { name: 'Decline and say why' })
  await hearthside.send('approve this')
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible()
  await box(hearthside).fill('not like that')
  await expect(why).toBeVisible()
  await box(hearthside).fill('! npm login')
  await expect(why).toBeHidden()

  await hearthside.send('queued')
  await box(hearthside).fill('! npm login')
  await page.getByRole('button', { name: 'Edit queued' }).click()
  await expect(box(hearthside)).toHaveValue('queued')
  await box(hearthside).fill('')
  await expect(box(hearthside)).toHaveValue('! npm login')
})

test('a message that is refused comes back without the command that was set aside for it', async ({ hearthside }) => {
  const { page } = hearthside
  const alert = page.getByRole('alert')
  await hearthside.send('approve this')
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible()
  await hearthside.send('queued')
  await box(hearthside).fill('! npm login')
  await page.getByRole('button', { name: 'Edit queued' }).click()
  await expect(box(hearthside)).toHaveValue('queued')
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const refuse = () => db.exec("CREATE TRIGGER broken BEFORE INSERT ON items BEGIN SELECT RAISE(FAIL, 'odd'); END")
  const accept = () => db.exec('DROP TRIGGER broken')
  refuse()
  await page.getByRole('button', { name: 'Decline and say why' }).click()
  await expect(alert).toBeVisible()
  await expect(box(hearthside)).toHaveValue('queued')

  accept()
  await page.getByRole('button', { name: 'Decline', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
  await expect(alert).toBeHidden()
  refuse()
  await box(hearthside).press('Enter')
  await expect(alert).toBeVisible()
  await expect(box(hearthside)).toHaveValue('queued')
  accept()
  db.close()
  await box(hearthside).fill('')
  await expect(box(hearthside)).toHaveValue('! npm login')
})
