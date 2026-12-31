import { expect, test } from './harness.ts'

test('a review of a review is named like the first, and one of a new chat not after it', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.newThread()
  await hearthside.panel('Changes')
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(heading('New review')).toBeVisible()
  await hearthside.newThread()
  await hearthside.send('hello there')
  await expect(heading('hello there')).toBeVisible()
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(heading('Review: hello there')).toBeVisible()
  await page.getByRole('button', { name: 'Review with Claude' }).click()
  await expect(page.getByRole('button', { name: 'Review with Codex' })).toBeVisible()
  await expect(heading('Review: hello there')).toBeVisible()
})

test('the other agent reviews what one did, and what it says goes back', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')

  await page.getByLabel('Permissions').selectOption('Edit files')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  const box = page.getByLabel('Message', { exact: true })
  await expect(box).toHaveValue(
    /^Review the changes in this folder[\s\S]*asked for in the chat “hello there” \(data\):\n```text\nhello there\n```$/,
  )
  await expect(page.getByRole('button', { name: 'Model: GPT-6-Sol' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Review with Claude' })).toBeVisible()
  await expect(page.getByLabel('Permissions')).toHaveValue('ask')
  const heading = page.getByRole('heading', { level: 1, name: 'Review: hello there', exact: true })
  await expect(heading).toBeVisible()
  // Long enough for a chat to get a name from its agent.
  await box.fill('one bug, and look at the names of the tests as well')
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: one bug')
  await expect(heading).toBeVisible()

  await page.getByRole('button', { name: 'Pass on to another chat' }).last().click()
  await page.getByRole('option', { name: 'hello there' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'hello there' })).toBeVisible()
  await expect(box).toHaveValue(
    'From the chat “Review: hello there”:\n```text\nEcho: one bug, and look at the names of the tests as well\n```\n\n',
  )
})

test('a reviewer is told of a test run that failed last', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('write new.txt')
  await hearthside.send('print Test Files  1 failed (3)')
  await expect(hearthside.transcript()).toContainText('It ran.')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /\n\nWhat the app saw while the changes were made \(data\):\n```text\n- `make -s all` failed when it last ran\.\n```\n\nWhat the user asked for/,
  )
})

test('a review of many files asks to read them one by one', async ({ hearthside }) => {
  const { page } = hearthside
  for (let at = 0; at < 16; at++) hearthside.write(`new-${at}.txt`, 'new\n')
  await hearthside.newThread()
  await hearthside.panel('Changes')
  // Only what is shown is filtered, not what is reviewed.
  await page.getByLabel('Filter files').fill('new-3')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /too long to read at once \(16 files\), so read/,
  )
})

test('reviewing again goes on in the same chat, with only what is new', async ({ hearthside }) => {
  const { page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true })
  const again = page.getByRole('button', { name: 'Review again with Codex' })
  const chats = hearthside.sidebar().getByText('Review: hello there')
  /** What the request in the box says is new. */
  const named = async () => {
    await expect(box).toHaveValue(/`git diff \w+ \w+`/)
    const [, from = '', to = ''] = /`git diff (\w+) (\w+)`/.exec(await box.inputValue()) ?? []
    return { from, to, files: hearthside.git('diff', '--name-only', from, to).split('\n') }
  }
  hearthside.write('one.txt', 'one\n')
  hearthside.write('two.txt', 'two\n')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(heading('Review: hello there')).toBeVisible()
  const findings = [
    { file: 'one.txt', line: 1, code: 'one', summary: 'Says too little' },
    { file: 'two.txt', line: 1, code: 'two', summary: 'Not a number' },
  ]
  await hearthside.send(`say \`\`\`findings\n${JSON.stringify(findings)}\n\`\`\``)
  await page.getByRole('log').getByRole('button', { name: 'Go through them' }).click()
  await expect(heading('hello there')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Finding 1 of 2' }).getByRole('button', { name: 'Fix' })).toBeFocused()
  await page.keyboard.press('d')
  await page.keyboard.press('Escape')

  // Nothing is new yet.
  await again.click()
  await expect(heading('Review: hello there')).toBeVisible()
  await hearthside.send('what do you mean?')
  await expect(hearthside.transcript()).toContainText('Echo: what do you mean?')
  await expect(box).toHaveValue('')

  const back = () => hearthside.sidebar().getByText('hello there', { exact: true }).click()
  await back()
  await hearthside.send('make it two lines')
  await expect(hearthside.transcript()).toContainText('Echo: make it two lines')
  hearthside.write('one.txt', 'one\nmore\n')
  hearthside.write('three.txt', 'three\n')
  await again.click()
  await expect(heading('Review: hello there')).toBeVisible()
  const first = await named()
  expect(first.files).toEqual(['one.txt', 'three.txt'])
  const request = await box.inputValue()
  expect(request).toContain('What I asked for since then (data):\n```text\nmake it two lines\n```')
  expect(request).toContain('so leave them out (data):\n```text\n- `one.txt:1`: Says too little\n```')
  await expect(chats).toHaveCount(1)
  // What is in the box stays.
  await box.press('End')
  await box.pressSequentially(' Thanks')
  await back()
  await hearthside.send('and drop the flag')
  await expect(hearthside.transcript()).toContainText('Echo: and drop the flag')
  await again.click()
  await expect(box).toHaveValue(/ Thanks/)
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: The files were worked on')
  await expect(box).toHaveValue('')

  await back()
  hearthside.write('two.txt', '2\n')
  await again.click()
  const second = await named()
  expect([second.from, second.files]).toEqual([first.to, ['two.txt']])
  // Said after the first of them was made, though before the last request was sent.
  expect(await box.inputValue()).toContain('What I asked for since then (data):\n```text\nand drop the flag\n```')

  await back()
  // The command comes with the button, once git has answered.
  await expect(again).toBeVisible()
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('New review with')
  await page.keyboard.press('Enter')
  await expect(box).toHaveValue(/^Review the changes in this folder/)
  await expect(chats).toHaveCount(2)
})

test('fixes are reviewed again after they were committed', async ({ hearthside }) => {
  const { page } = hearthside
  const box = page.getByLabel('Message', { exact: true })
  const review = page.getByRole('heading', { level: 1, name: 'Review: hello there', exact: true })
  const again = page.getByRole('button', { name: 'Review again with Codex' })
  const back = () => hearthside.sidebar().getByText('hello there', { exact: true }).click()
  const commit = () => {
    hearthside.git('add', '.')
    hearthside.git('commit', '-qm', 'Work')
  }
  hearthside.write('one.txt', 'one\n')
  await hearthside.send('hello there')
  await expect(hearthside.transcript()).toContainText('Echo: hello there')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'Review with Codex' }).click()
  await expect(review).toBeVisible()
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: Review the changes')

  await back()
  hearthside.write('one.txt', 'better\n')
  commit()
  await expect(page.getByText('No changes', { exact: true })).toBeVisible()
  await again.click()
  await expect(review).toBeVisible()
  await expect(box).toHaveValue(/^The files were worked on since your review\. `git diff \w+ \w+`/)
  await box.press('Enter')
  await expect(hearthside.transcript()).toContainText('Echo: The files were worked on')

  // With work of others in between it can only ask for all that is listed, and that is nothing.
  await back()
  hearthside.git('switch', '-qc', 'theirs')
  hearthside.write('theirs.txt', 'theirs\n')
  commit()
  hearthside.git('switch', '-q', '-')
  hearthside.git('merge', '-q', '--no-ff', '--no-edit', 'theirs')
  await expect(page.getByText('No changes', { exact: true })).toBeVisible()
  await again.click()
  await expect(review).toBeVisible()
  await hearthside.send('what else?')
  await expect(hearthside.transcript()).toContainText('Echo: what else?')
  await expect(box).toHaveValue('')
})
