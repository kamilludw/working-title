import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Locator } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
/** Starts again with conversations that the agents had elsewhere. */
const withConversations = async (hearthside: Hearthside, all: Record<string, ReadonlyArray<object>>) => {
  const file = join(hearthside.home, 'conversations.json')
  writeFileSync(file, JSON.stringify(all))
  await hearthside.app.close()
  await hearthside.launch({ HEARTHSIDE_CONVERSATIONS: file })
}
const HOUR = 3_600_000

test('go on with a conversation from a terminal', async ({ hearthside }) => {
  const tree = join(dirname(hearthside.project), 'shop-prices')
  mkdirSync(dirname(tree), { recursive: true })
  hearthside.git('worktree', 'add', '-qb', 'prices', tree)
  const kept = (number: number, title: string, cwd = hearthside.project) => ({
    ...{ id: uuid(number), title, cwd, at: Date.now() - number * HOUR },
  })
  await withConversations(hearthside, {
    claude: [
      kept(1, 'Fix the price of the red hammer'),
      ...[4, 5, 6, 7].map((number) => kept(number, `Older ${number}`)),
    ],
    codex: [
      kept(2, 'Round the prices', tree),
      kept(3, 'Tidy up the basket', join(hearthside.project, '.claude/worktrees/basket')),
    ],
  })
  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const first = page.getByRole('button', { name: /Fix the price/ })
  await expect(page.getByRole('button', { name: 'Show conversations' })).toBeVisible()
  await expect(first).toBeHidden()
  await page.getByRole('button', { name: 'Show conversations' }).click()
  await expect(first).toContainText('1 h')
  await expect(page.getByRole('button', { name: /Round the prices/ })).toContainText('shop-prices')
  await expect(page.getByRole('button', { name: /Tidy up the basket/ })).toContainText('basket · removed')
  await expect(page.getByRole('button', { name: /Older/ })).toHaveCount(2)

  await first.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Fix the price of the red hammer' })).toBeVisible()
  await expect(hearthside.transcript()).toContainText('Answered in a terminal.')
  await hearthside.send('go on')
  await expect(hearthside.transcript()).toContainText('Resumed echo: go on')

  // The rest is a search away, without what is here already.
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await page.getByRole('button', { name: 'Show conversations' }).click()
  await page.getByRole('button', { name: 'Show more' }).click()
  const dialog = page.getByRole('dialog', { name: 'Bring in a conversation' })
  await expect(dialog.getByRole('option')).toHaveCount(6)
  await page.keyboard.type('round')
  await expect(dialog.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Round the prices' })).toBeVisible()
  // It works where it did before.
  await hearthside.send('write here.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await expect.poll(() => hearthside.git('-C', tree, 'status', '--short')).toBe('?? here.txt')
})

test('find one with the keyboard, also when an agent can’t tell', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('bring in')
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Bring in a conversation' })
  await expect(dialog.getByRole('status')).toHaveText('Nothing found.')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // This breaks what Codex says, but not what Claude does.
  await withConversations(hearthside, {
    claude: [{ id: uuid(1), title: 'Paint it blue', cwd: hearthside.project, at: Date.now() }],
    codex: [{ id: 'nonsense', title: 'Broken', cwd: hearthside.project, at: 0 }],
  })
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.page.keyboard.press('Meta+k')
  await hearthside.page.keyboard.type('bring in')
  await hearthside.page.keyboard.press('Enter')
  const again = hearthside.page.getByRole('dialog', { name: 'Bring in a conversation' })
  await expect(again.getByRole('status')).toContainText('Codex:')
  await again.getByRole('option', { name: /Paint it blue/ }).click()
  await expect(hearthside.page.getByRole('heading', { level: 1, name: 'Paint it blue' })).toBeVisible()
})

test('a conversation that takes a while to bring in does not take you from what you do', async ({ hearthside }) => {
  await withConversations(hearthside, {
    claude: ['Paint it blue', 'Paint it red'].map((title, at) => ({
      ...{ id: uuid(at + 1), title, cwd: hearthside.project, at: Date.now() - HOUR },
    })),
  })
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const heading = page.getByRole('heading', { level: 1 })
  const bringIn = async (title: string, meanwhile: () => Promise<void>) => {
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('bring in')
    await page.keyboard.press('Enter')
    const one = page.getByRole('dialog', { name: 'Bring in a conversation' }).getByRole('option', { name: title })
    await expect(one).toBeVisible()
    await hearthside.beforeAnswers(async () => {
      await page.keyboard.type(title.slice(-4))
      await page.keyboard.press('Enter')
      await meanwhile()
    })
  }
  await message.click()
  await bringIn('Paint it blue', async () => {
    await message.click()
    await page.keyboard.type('Half a ')
  })
  await expect(hearthside.sidebar().getByRole('button', { name: 'Claude Paint it blue Unread' })).toBeVisible()
  await page.keyboard.type('thought')
  await expect(message).toHaveValue('Half a thought')
  await expect(heading).toHaveText('New chat')

  // A key that does nothing by itself is no reason to stay.
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await bringIn('Paint it red', () => page.keyboard.press('Meta'))
  // Not behind the panel.
  await expect(heading).toHaveText('Paint it red')
})

test('a second press on a conversation still opens it', async ({ hearthside }) => {
  await withConversations(hearthside, {
    claude: ['Paint it blue', 'Paint it red'].map((title, at) => ({
      ...{ id: uuid(at + 1), title, cwd: hearthside.project, at: Date.now() - HOUR },
    })),
  })
  const { page } = hearthside
  const bringIn = async (title: string, press: (one: Locator) => Promise<void>) => {
    await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
    await page.getByRole('button', { name: 'Show conversations' }).click()
    const one = page.getByRole('button', { name: title })
    await expect(one).toBeVisible()
    await hearthside.beforeAnswers(() => press(one))
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
  }
  // An impatient one, on what is disabled by then.
  await bringIn('Paint it blue', async (one) => {
    await one.click()
    await expect(one).toBeDisabled()
    await page.waitForTimeout(700)
    await one.click({ force: true })
  })
  // A key held too long.
  await bringIn('Paint it red', async (one) => {
    await one.focus()
    await page.keyboard.down('Enter')
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
  })
})
