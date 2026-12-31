import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

test('the search of all chats finds one, and opens it at the words', async ({ hearthside }) => {
  const kept = (number: number, title: string, said: ReadonlyArray<string> = []) => ({
    ...{ id: uuid(number), title, cwd: hearthside.project, at: Date.now() - number * HOUR, said },
  })
  const later = Array.from({ length: 30 }, (_, at) => `Later ${at}\n\n`.repeat(5))
  await withConversations(hearthside, {
    claude: [kept(1, 'Upload worker times out', ['Looking.', 'So the retry limit is 5 now.', ...later])],
    codex: [kept(2, 'Fix the flaky upload', ['I set the retry limit in queue.ts.'])],
  })
  const { page } = hearthside
  const reading = join(hearthside.home, 'still-reading')
  writeFileSync(reading, '')
  await hearthside.send('what was the retry limit?')
  await expect(hearthside.transcript()).toContainText('Echo: what was')

  const search = page.getByRole('dialog', { name: 'Search all chats' })
  const options = search.getByRole('option')
  const look = async (words: string) => {
    await page.keyboard.press('Meta+Shift+k')
    await page.keyboard.type(words)
  }
  await look('retry limit')
  await expect(options).toHaveCount(3)
  await expect(search.getByRole('status')).toHaveText('Conversations from elsewhere are still being read.')
  rmSync(reading)
  await expect(search.getByRole('status')).toBeHidden()
  await expect(search.getByText('Not brought in yet')).toBeVisible()
  await expect(options.nth(0)).toContainText('what was the retry limit?')
  await expect(options.nth(1)).toContainText(/Upload worker times out shop.*So the retry limit is 5 now/)
  await expect(options.nth(2)).toContainText('Fix the flaky upload')

  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Upload worker times out' })).toBeVisible()
  await expect(hearthside.transcript().getByText('So the retry limit is 5 now.')).toBeInViewport()
  await expect(hearthside.transcript().getByText('Later 29').first()).not.toBeInViewport()

  // Now it is a chat like any other.
  await look('retry limit is 5')
  await expect(options).toHaveCount(1)
  await expect(search.getByText('Not brought in yet')).toBeHidden()
  await page.keyboard.press('Escape')
  // What only a command has isn't found.
  await look('README.md')
  await expect(search.getByRole('status')).toHaveText('Nothing found.')
  await page.keyboard.press('Escape')
  // Nor does it seem as if there were nothing when an agent can't tell.
  writeFileSync(join(hearthside.home, 'signed-out'), '')
  await hearthside.app.close()
  await hearthside.launch({ HEARTHSIDE_CONVERSATIONS: join(hearthside.home, 'conversations.json') })
  await expect(hearthside.page.getByRole('heading', { level: 1 })).toBeVisible()
  await hearthside.page.keyboard.press('Meta+Shift+k')
  await hearthside.page.keyboard.type('flaky')
  await expect(hearthside.page.getByRole('dialog').getByRole('status')).toHaveText(
    'Nothing found. Codex and Claude could not be asked.',
  )
})

test('what is found later leaves the mark where it is', async ({ hearthside }) => {
  const kept = (number: number, title: string, said: string) => ({
    ...{ id: uuid(number), title, cwd: hearthside.project, at: Date.now() - number * HOUR, said: [said] },
  })
  const codex = [kept(3, 'Oldest', 'The retry limit is 3.'), kept(2, 'Older', 'The retry limit is 4.')]
  const reading = join(hearthside.home, 'still-reading')
  writeFileSync(reading, '')
  await withConversations(hearthside, { codex, claude: [kept(1, 'Newest', 'Not read yet.')] })
  const { page } = hearthside
  const options = page.getByRole('dialog', { name: 'Search all chats' }).getByRole('option')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.keyboard.press('Meta+Shift+k')
  await page.keyboard.type('retry limit')
  await expect(options).toHaveCount(2)
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true')
  // The same is found with it.
  await page.keyboard.press('Space')
  // Nobody has moved it, but it was seen there.
  const next = join(hearthside.home, 'next.json')
  writeFileSync(next, JSON.stringify({ codex, claude: [kept(1, 'Newest', 'The retry limit is 5.')] }))
  // In one go, as it is being read.
  renameSync(next, join(hearthside.home, 'conversations.json'))
  await expect(options).toHaveCount(3)
  await expect(options.nth(0)).toContainText('Newest')
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  rmSync(reading)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Older')
})

test('bring in several at once with the keyboard, one of which is gone', async ({ hearthside }) => {
  const titles = ['Paint it blue', 'Paint it red', 'Round the prices', 'Tidy up']
  const kept = (title: string, at: number) => ({
    ...{ id: uuid(at + 1), title, cwd: hearthside.project, at: Date.now() - (at + 1) * HOUR },
  })
  await withConversations(hearthside, {
    claude: titles.slice(0, 2).map(kept),
    codex: titles.slice(2).map((title, at) => kept(title, at + 2)),
  })
  const { page } = hearthside
  await hearthside.send('hello')
  const open = async () => {
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('bring in')
    await page.keyboard.press('Enter')
  }
  await open()
  const dialog = page.getByRole('dialog', { name: 'Bring in a conversation' })
  const options = dialog.getByRole('option')
  await expect(options).toHaveCount(4)
  await expect(dialog.getByText('⌘⏎ ticks several')).toBeVisible()
  await options.nth(0).click({ modifiers: ['Meta'] })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Meta+Enter')
  await expect(dialog.getByRole('option', { checked: true })).toHaveCount(2)
  // A click ticks too, now that some are, and what is ticked stays so while another is looked for.
  await options.nth(3).click()
  await options.nth(3).click()
  await page.keyboard.type('round')
  await expect(options).toHaveCount(1)
  await page.keyboard.press('Meta+Enter')
  await page.keyboard.press('Meta+a')
  await page.keyboard.press('Backspace')
  await expect(dialog.getByRole('option', { checked: true })).toHaveCount(3)
  await expect(dialog.getByRole('button', { name: /^Bring in 3/ })).toBeVisible()
  // The second one goes before it is copied.
  const conversations = { claude: [kept('Paint it blue', 0)], codex: [kept('Round the prices', 2)] }
  writeFileSync(join(hearthside.home, 'conversations.json'), JSON.stringify(conversations))
  await page.keyboard.press('Enter')
  const sidebar = hearthside.sidebar()
  await expect(sidebar.getByRole('button', { name: 'Claude Paint it blue Unread' })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: 'Codex Round the prices Unread' })).toBeVisible()
  await expect(page.getByText('Not brought in: “Paint it red”: It is gone.')).toBeVisible()
  await expect(sidebar.getByText('Paint it red')).toHaveCount(0)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('hello')
})

test('one that went on elsewhere is offered again, and becomes a second chat', async ({ hearthside }) => {
  const title = `Paint it blue ${'and then some more of it '.repeat(6).trim()}`
  const one = (at: number) => ({ claude: [{ id: uuid(1), title, cwd: hearthside.project, at }] })
  await withConversations(hearthside, one(Date.now() - HOUR))
  const { page } = hearthside
  const chats = hearthside.sidebar().getByRole('button', { name: 'Claude Paint it blue' })
  const show = async () => {
    await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
    await page.getByRole('button', { name: 'Show conversations' }).click()
  }
  await show()
  await page.getByTitle('Bring in “Paint it blue').click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Paint it blue')
  await hearthside.send('said here')
  await expect(hearthside.transcript()).toContainText('Resumed echo: said here')
  await show()
  await expect(page.getByText('None', { exact: true }).last()).toBeVisible()

  writeFileSync(join(hearthside.home, 'conversations.json'), JSON.stringify(one(Date.now() + HOUR)))
  await chats.click()
  // The list is kept for a moment.
  await page.waitForTimeout(1_000)
  await show()
  const again = page.getByTitle('Bring in “Paint it blue')
  // Next to a title that would fill the row.
  const isWhole = (row: Locator) =>
    row.getByText('went on since').evaluate((it) => it.clientWidth > 60 && it.scrollWidth <= it.clientWidth)
  await expect.poll(() => isWhole(again)).toBe(true)
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('bring in')
  await page.keyboard.press('Enter')
  const option = page.getByRole('dialog', { name: 'Bring in a conversation' }).getByRole('option')
  await expect.poll(() => isWhole(option)).toBe(true)
  await page.keyboard.press('Escape')
  await again.click()
  await expect(chats).toHaveCount(2)
  await expect(hearthside.transcript()).not.toContainText('said here')
  await chats.last().click()
  await expect(hearthside.transcript()).toContainText('said here')
})
