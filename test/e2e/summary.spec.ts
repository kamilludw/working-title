import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, type Hearthside, test } from './harness.ts'

/** A chat that goes on from its summary with the next message. */
const makeLong = async (hearthside: Hearthside, summary: object | null) => {
  for (let turn = 1; turn <= 5; turn++) {
    await hearthside.send(`turn ${turn}`)
    await expect(hearthside.transcript()).toContainText(`Echo: turn ${turn}`)
  }
  await expect(hearthside.page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await hearthside.app.close()
  // As if that was over an hour ago.
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const short = {
    ...{ of: 'fake-thread', providerThreadId: 'copy of fake-thread', cwd: hearthside.project, from: 0 },
    ...{ context: { used: 21_000, size: 200_000 }, sharedSeen: null },
    summary,
  }
  db.prepare('UPDATE threads SET short = ?').run(JSON.stringify(short))
  db.close()
  await hearthside.launch()
}

test('a long chat goes on from a summary after an hour, and takes the whole conversation back', async ({
  hearthside,
}) => {
  await makeLong(hearthside, { text: 'You asked for five things.', keptLast: true })
  await hearthside.send('the morning after')
  const transcript = hearthside.transcript()
  await expect(transcript).toContainText('Resumed echo: the morning after')
  await transcript.getByText('Goes on from a summary, 200k → 21k tokens.').click()
  await expect(transcript).toContainText('You asked for five things.')
  const whole = transcript.getByRole('button', { name: 'Use the whole conversation' })
  await whole.click()
  await expect(whole).toHaveCount(0)
  await hearthside.send('and now')
  await expect(transcript).toContainText('Claude goes on. It gets what was done meanwhile')
  await expect(transcript).toContainText('You went on with this chat from a summary of it')
})

test('the whole conversation can be taken back without the text of the summary, once its agent is the last one', async ({
  hearthside,
}) => {
  await makeLong(hearthside, null)
  await hearthside.send('the morning after')
  const transcript = hearthside.transcript()
  await expect(transcript).toContainText('Goes on from a summary, 200k → 21k tokens.')
  const whole = transcript.getByRole('button', { name: 'Use the whole conversation' })
  await expect(whole).toBeEnabled()

  const { page } = hearthside
  const pick = async (family: string, version: string) => {
    await page.getByRole('button', { name: 'Model:' }).click()
    await page.getByRole('menuitem', { name: family }).hover()
    await page.getByRole('menuitemradio', { name: version, exact: true }).click()
    await expect(page.getByRole('menu', { name: 'Model' })).toBeHidden()
  }
  await pick('Sol', '6')
  await expect(whole).toHaveCount(0)
  await hearthside.send('for the other')
  await expect(transcript).toContainText('Codex takes over.')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  // Sol has a 5.6 too.
  await pick('Opus', '5.5')
  await expect(whole).toHaveCount(0)
  await hearthside.send('back again')
  await expect(transcript).toContainText('Claude goes on.')
  await whole.click()
  await expect(whole).toHaveCount(0)
})

test('long chats are only summarised once that is switched on', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Anthropic' }).click()
  const settings = page.getByRole('region', { name: 'Anthropic' })
  const summaries = settings.getByRole('switch', { name: 'Summarise long chats while you are away' })
  await expect(summaries).not.toBeChecked()
  await expect(settings).toContainText('one click takes the whole conversation back')
  await summaries.click()
  await expect(summaries).toBeChecked()
})
