import { expect, type Hearthside, test } from './harness.ts'

const line = ({ page }: Hearthside) => page.getByRole('region', { name: 'Second answer' })
const ask = async ({ page }: Hearthside, agent = 'Codex') => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('without showing it')
  await page.getByRole('option', { name: `Ask ${agent} too, without showing it this answer` }).click()
}

test('ask the other agent too, without showing it the answer', async ({ hearthside }) => {
  const { page } = hearthside
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  const opens = page.getByRole('button', { name: 'Open “Second answer: print it differs”' })
  await hearthside.send('print it differs')
  await expect(hearthside.transcript()).toContainText('It ran.')
  await ask(hearthside)
  const result = 'Codex says otherwise: the 13:38 change broke PayPal orders.'
  await expect(hearthside.transcript()).toContainText(result)
  await expect(line(hearthside)).toBeHidden()
  await expect(hearthside.sidebar().getByRole('button', { name: /Second answer/ })).toBeHidden()
  await opens.click()
  await expect(heading('Second answer: print it differs')).toBeVisible()
  await expect(page.getByText('Archived', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Permissions')).toHaveValue('ask')

  // A new chat still starts with the agent of the first.
  await hearthside.newThread()
  await expect(page.getByRole('button', { name: 'Model: Opus 5.6' })).toBeVisible()
})

test('see how far the other agent is, and go on meanwhile', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('without showing it')
  await expect(page.getByRole('option', { name: /without showing it/ })).toBeHidden()
  await page.keyboard.press('Escape')

  await hearthside.send('hold')
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Done at last.')
  await ask(hearthside)
  await expect(line(hearthside)).toHaveText('Codex is working on the same question…')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')
  await line(hearthside).getByRole('button', { name: 'Open “Second answer: hold”' }).click()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(hearthside.transcript()).toContainText('Stopped.')
  await hearthside.sidebar().getByRole('button', { name: 'Claude hold' }).click()
  await expect(line(hearthside)).toHaveText('Codex stopped before it answered the same question')

  await line(hearthside).getByRole('button', { name: 'Open “Second answer: hold”' }).click()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('archive this')
  await page.keyboard.press('Enter')
  await hearthside.sidebar().getByRole('button', { name: 'Claude hold' }).click()
  await expect(line(hearthside)).toBeHidden()

  await hearthside.newThread()
  await hearthside.send('approve')
  await page.getByRole('button', { name: 'Allow once' }).click()
  await expect(hearthside.transcript()).toContainText('You chose accept')
  await ask(hearthside)
  await expect(line(hearthside)).toHaveText('Codex needs your answer to go on with the same question')
})

test('the result waits for the end of what the first agent is at', async ({ hearthside }) => {
  await hearthside.send('hold')
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Done at last.')
  await ask(hearthside)
  await expect(line(hearthside)).toHaveText('Codex is working on the same question…')
  await hearthside.send('wait')
  hearthside.goOn()
  await expect(line(hearthside)).toHaveText('Codex has answered the same question')
  const result = 'Codex, without opening a file: '
  await expect(hearthside.transcript()).not.toContainText(result)
  await hearthside.page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(hearthside.transcript()).toContainText(result)
  await expect(line(hearthside)).toBeHidden()
})
