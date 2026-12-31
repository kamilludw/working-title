import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from './harness.ts'

test('edit what both agents know: instructions, MCP servers, skills and memory', async ({ hearthside }) => {
  const { home, page } = hearthside
  const agents = join(home, '.agents')
  mkdirSync(join(agents, 'skills/pdf'), { recursive: true })
  writeFileSync(join(agents, 'skills/pdf/SKILL.md'), 'Read PDFs')

  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Shared context' }).click()
  const instructions = page.getByLabel('Instructions', { exact: true }).getByRole('textbox')
  await instructions.fill('Be brief.')
  await instructions.press('Meta+s')
  await expect(page.getByRole('button', { name: 'Save' })).toBeHidden()
  expect(readFileSync(join(agents, 'AGENTS.md'), 'utf8')).toBe('Be brief.')

  // Typed, saved and typed on, faster than the page is drawn.
  await instructions.evaluate((box: HTMLTextAreaElement) => {
    const type = (text: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text)
      box.dispatchEvent(new Event('input', { bubbles: true }))
    }
    type('Be kind.')
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
    type('Be kind. And brief.')
  })
  await expect.poll(() => readFileSync(join(agents, 'AGENTS.md'), 'utf8')).toBe('Be kind.')
  await page.waitForTimeout(300)
  await expect(instructions).toHaveValue('Be kind. And brief.')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('button', { name: 'Save' })).toBeHidden()
  expect(readFileSync(join(agents, 'AGENTS.md'), 'utf8')).toBe('Be kind. And brief.')

  // Saved while typing in the middle: the text from before never comes back, and the caret stays.
  const seen = await instructions.evaluate(async (box: HTMLTextAreaElement) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Be very kind. And brief.')
    box.setSelectionRange(7, 7)
    box.dispatchEvent(new Event('input', { bubbles: true }))
    const values = new Set<string>()
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
    const start = performance.now()
    while (performance.now() - start < 500) {
      await new Promise(requestAnimationFrame)
      values.add(`${box.value} ${box.selectionStart}`)
    }
    return [...values]
  })
  expect(seen).toEqual(['Be very kind. And brief. 7'])
  await expect(page.getByRole('button', { name: 'Save' })).toBeHidden()

  // An agent writes it while the user does.
  await instructions.fill('Be very brief.')
  writeFileSync(join(agents, 'AGENTS.md'), 'Agent was here.')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('alert')).toContainText('changed this meanwhile')
  await expect(instructions).toHaveValue('Be very brief.')
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(instructions).toHaveValue('Agent was here.')

  await page.getByRole('button', { name: 'Add server' }).click()
  await page.getByLabel('Name', { exact: true }).fill('github')
  await page.getByLabel('Command or address').fill('npx -y some-server')
  await page.getByLabel('Variables').fill('NOT_SET_HERE')
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  const servers = page.getByRole('region', { name: 'MCP servers' })
  await expect(servers).toContainText('NOT_SET_HERE is not set')
  await hearthside.answer(0)
  await servers.getByRole('button', { name: 'Delete github' }).click()
  await expect(servers).not.toContainText('github')
  writeFileSync(join(agents, 'mcp.json'), '{ "mcpServers": { "port": { "command": "x", "env": { "PORT": 3000 } } } }')
  await page.getByRole('button', { name: 'General' }).click()
  await page.getByRole('button', { name: 'Shared context' }).click()
  await expect(servers).toContainText('Not valid')

  await page.getByRole('button', { name: 'pdf' }).click()
  const skill = page.getByLabel('SKILL.md of pdf')
  await expect(skill).toHaveValue('Read PDFs')
  await expect(page.getByRole('button', { name: 'pdf' })).toContainText('Codex can’t use it: no description')
  await skill.fill('---\ndescription: Read PDFs\n---\n')
  await skill.press('Meta+s')
  await expect(page.getByRole('button', { name: 'pdf' })).not.toContainText('Codex')

  await page.getByRole('button', { name: 'Back' }).click()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const [project = ''] = readdirSync(join(agents, 'memory'))
  const note = join(agents, 'memory', project, 'tea.md')
  writeFileSync(note, '---\nname: tea\ndescription: How to make it\n---\nBoil water.\n')
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await page.getByRole('button', { name: 'tea How to make it' }).click()
  await page.getByLabel('tea.md').press('End')
  await page.getByLabel('tea.md').fill('No tea.')
  await page.getByLabel('tea.md').press('Meta+s')
  await expect.poll(() => readFileSync(note, 'utf8')).toBe('No tea.')
  expect(existsSync(join(agents, 'memory', project, 'MEMORY.md'))).toBe(false)
})

test('a wrong note goes to the Trash, with its line in the index and what was typed in it', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await app.evaluate(({ shell }) => {
    shell.trashItem = async (path) => process.getBuiltinModule('node:fs').rmSync(path)
  })
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  const file = (name: string) => join(memory, folder, name)
  const [tea, wrong] = ['- [Tea](tea.md) — boil water\n', '- [Wrong](wrong.md) — nonsense\n']
  writeFileSync(file('tea.md'), 'Boil water.')
  writeFileSync(file('wrong.md'), 'Nonsense.')
  writeFileSync(file('MEMORY.md'), `${wrong}${tea}`)
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await page.getByRole('button', { name: 'Index What agents see first' }).click()
  await expect(page.getByLabel('MEMORY.md')).toHaveValue(`${wrong}${tea}`)
  await page.getByRole('button', { name: /^wrong / }).click()
  await page.getByLabel('wrong.md').fill('Typed')
  const kept = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('wrong.md')).length)
  expect(await kept()).toBe(1)

  // An agent wrote in it after it was listed.
  writeFileSync(file('wrong.md'), '---\ndescription: Better\n---\n')
  const bin = page.getByRole('button', { name: 'Delete wrong' })
  await bin.click()
  await expect(page.getByRole('alert')).toContainText('changed this meanwhile')
  await expect(page.getByRole('button', { name: 'wrong Better' })).toBeVisible()
  await expect(page.getByLabel('wrong.md')).toHaveValue('Typed')
  // A second click so soon would count as a double one.
  await bin.press('Enter')
  await expect(bin).toBeHidden()
  await expect(page.getByLabel('MEMORY.md')).toHaveValue(tea)
  await expect(page.getByRole('button', { name: /^tea / })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Delete Index' })).toBeHidden()
  expect(existsSync(file('wrong.md'))).toBe(false)
  expect(readFileSync(file('MEMORY.md'), 'utf8')).toBe(tea)
  expect(await kept()).toBe(0)
})

test('the index stays in reach after the last note is deleted', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await app.evaluate(({ shell }) => {
    shell.trashItem = async (path) => process.getBuiltinModule('node:fs').rmSync(path)
  })
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  const file = (name: string) => join(memory, folder, name)
  const line = '- [Wrong](wrong.md), see [docs](https://example.com)\n'
  writeFileSync(file('wrong.md'), 'Nonsense.')
  writeFileSync(file('MEMORY.md'), line)
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const index = page.getByRole('button', { name: 'Index What agents see first' })
  await index.click()
  await page.getByLabel('MEMORY.md').fill('Typed')
  await page.getByRole('button', { name: 'Delete wrong' }).press('Enter')
  await expect(page.getByText('None', { exact: true })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ has: index }).locator(':focus')).toBeVisible()
  await expect(page.getByLabel('MEMORY.md')).toHaveValue('Typed')
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByLabel('MEMORY.md')).toHaveValue(line)
  await page.getByLabel('MEMORY.md').fill('')
  await page.getByLabel('MEMORY.md').press('Meta+s')
  await expect(index).toBeHidden()
  expect(readFileSync(file('MEMORY.md'), 'utf8')).toBe('')
})

test('a long note name ends before the bin in a small window', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  const name = 'how the customer statements and invoices are made every month'
  writeFileSync(join(memory, folder, 'long.md'), `---\nname: ${name}\n---\n`)
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 500))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(640)
  const row = page.getByRole('button', { name: new RegExp(`^${name}`) })
  expect(await row.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(true)
  await expect(row.getByTitle(name)).toBeVisible()
  const bin = page.getByRole('button', { name: `Delete ${name}` })
  // What is above it may still be loading.
  await expect(async () => {
    await bin.scrollIntoViewIfNeeded()
    await expect(bin).toBeInViewport({ ratio: 1, timeout: 500 })
  }).toPass()
})

test('Claude’s own memory becomes that of the project, but not while a chat works', async ({ hearthside }) => {
  const { home, page, project } = hearthside
  const claude = join(home, '.claude/projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  mkdirSync(claude, { recursive: true })
  writeFileSync(join(claude, 'tea.md'), '---\nname: tea\ndescription: How to make it\n---\nBoil water.\n')
  writeFileSync(join(claude, 'MEMORY.md'), '# Memory\n- [Tea](tea.md) — boil water\n')
  await hearthside.send('hold')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  const memory = join(home, '.agents/memory')
  await expect.poll(() => existsSync(memory) && readdirSync(memory).length).toBe(1)
  const [folder = ''] = readdirSync(memory)
  writeFileSync(join(memory, folder, 'jam.md'), 'jam')
  writeFileSync(join(memory, folder, 'MEMORY.md'), '- [Jam](jam.md)\n')

  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const use = page.getByRole('button', { name: 'Use Claude’s own memory (1 note)' })
  await use.click()
  await expect(page.getByText('A chat is still working in this repo.')).toBeVisible()
  await expect(use).toBeEnabled()
  expect(readdirSync(memory)).toEqual([folder])
  hearthside.goOn()
  await expect(async () => {
    await use.click({ timeout: 500 })
    await expect(use).toBeHidden({ timeout: 500 })
  }).toPass()
  await expect(page.getByRole('button', { name: 'tea How to make it' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^jam/ })).toBeVisible()
  const about = page.getByText('Claude uses it outside this app too.')
  await expect(about).toContainText(
    new RegExp(`is ~/\\.agents/memory/${folder}\\.\\d+\\.old\\. To go back, put it in place of the link ${folder}\\.$`),
  )
  await page.getByRole('button', { name: /^Index/ }).click()
  await page.getByLabel('MEMORY.md').fill('# Memory\n- mine\n')
  await page.getByLabel('MEMORY.md').press('Meta+s')
  await expect(page.getByRole('button', { name: 'Save' })).toBeHidden()
  expect(readFileSync(join(claude, 'MEMORY.md'), 'utf8')).toBe('# Memory\n- mine\n')
})

test('the page says when the index is full, also with Claude’s notes, and has an agent tidy it up', async ({
  hearthside,
}) => {
  const { home, page, project } = hearthside
  const claude = join(home, '.claude/projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  mkdirSync(claude, { recursive: true })
  const names = Array.from({ length: 33 }, (_, i) => `n${i}`)
  for (const name of names) writeFileSync(join(claude, `${name}.md`), name)
  writeFileSync(join(claude, 'MEMORY.md'), names.map((name) => `- [${name}](${name}.md)`).join('\n'))
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const use = page.getByRole('button', { name: /^Use Claude’s own memory/ })
  await expect(use).toBeVisible()
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  const fill = (lines: number) =>
    writeFileSync(join(memory, folder, 'MEMORY.md'), Array.from({ length: lines }, (_, i) => `- ${i}\n`).join(''))
  const again = async () => {
    await hearthside.newThread()
    await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  }
  const index = page.getByRole('button', { name: /^Index/ })
  const tidy = page.getByRole('button', { name: 'Tidy up' })
  fill(179)
  await again()
  await expect(index).toHaveText(/What agents see first/)
  await expect(tidy).toBeHidden()
  await use.click()
  await expect(index).toHaveText(/Agents don’t see its last 12 lines/)
  await tidy.click()
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(
    /^MEMORY\.md, the index of this project’s memory, has 212 lines and 1,\d{3} characters\./,
  )
  await expect(message).toBeFocused()
  await expect(hearthside.transcript()).not.toContainText('MEMORY.md')
  fill(184)
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await expect(index).toHaveText(/Nearly full: 184 of 200 lines/)
  // Whole in the smallest window too, also with the longest text.
  writeFileSync(join(memory, folder, 'MEMORY.md'), `- ${'x'.repeat(23_098)}`)
  await again()
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 760))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(640)
  const warning = index.getByText('Nearly full: 23,100 of 25,000 characters')
  await expect(warning).toBeVisible()
  expect(await warning.evaluate((it) => it.scrollWidth - it.clientWidth)).toBe(0)
})

test('keeps unsaved instructions while the user looks elsewhere, and after a restart', async ({ hearthside }) => {
  // The window is another one after the restart.
  const button = (name: string) => hearthside.page.getByRole('button', { name })
  const instructions = () => hearthside.page.getByLabel('Instructions', { exact: true }).getByRole('textbox')
  const file = join(hearthside.home, '.agents/AGENTS.md')
  await hearthside.page.keyboard.press('Meta+,')
  await button('Shared context').click()
  await instructions().fill('Long instructions')
  await button('General').click()
  await expect(instructions()).toBeHidden()
  await hearthside.restart()
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await hearthside.page.keyboard.press('Meta+,')
  await button('Shared context').click()
  await expect(instructions()).toHaveValue('Long instructions')
  // Somebody else wrote it meanwhile.
  mkdirSync(join(hearthside.home, '.agents'), { recursive: true })
  writeFileSync(file, 'Theirs')
  await button('Save').click()
  await expect(hearthside.page.getByRole('alert')).toBeVisible()
  expect(readFileSync(file, 'utf8')).toBe('Theirs')
  await expect(instructions()).toHaveValue('Long instructions')
  await button('Reload').click()
  await expect(instructions()).toHaveValue('Theirs')
  await instructions().fill('Long instructions')
  await button('Save').click()
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('Long instructions')
  await expect(button('Save')).toBeHidden()
  await expect(instructions()).toHaveValue('Long instructions')
})

test('a change that is taken back is no change', async ({ hearthside }) => {
  const save = () => hearthside.page.getByRole('button', { name: 'Save' })
  const instructions = () => hearthside.page.getByLabel('Instructions', { exact: true }).getByRole('textbox')
  const open = async () => {
    await hearthside.page.keyboard.press('Meta+,')
    await hearthside.page.getByRole('button', { name: 'Shared context' }).click()
  }
  const file = join(hearthside.home, '.agents/AGENTS.md')
  mkdirSync(join(hearthside.home, '.agents'), { recursive: true })
  writeFileSync(file, 'Be brief')
  await open()
  await expect(instructions()).toHaveValue('Be brief')
  // Taken back while it is being saved: what was typed last stays, unsaved.
  await instructions().evaluate((box: HTMLTextAreaElement) => {
    const type = (text: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text)
      box.dispatchEvent(new Event('input', { bubbles: true }))
    }
    type('Be kind')
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
    type('Be brief')
  })
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('Be kind')
  await hearthside.page.waitForTimeout(300)
  await expect(instructions()).toHaveValue('Be brief')
  await save().click()
  await expect(save()).toBeHidden()
  expect(readFileSync(file, 'utf8')).toBe('Be brief')

  await instructions().press('End')
  await instructions().press('x')
  await expect(save()).toBeVisible()
  await instructions().press('Backspace')
  await expect(save()).toBeHidden()
  writeFileSync(file, 'Theirs')
  await hearthside.restart()
  await expect(hearthside.page.getByRole('toolbar', { name: 'Panels' })).toBeVisible()
  await open()
  await expect(instructions()).toHaveValue('Theirs')
})

test('after a note is deleted, Enter doesn’t take what was typed in the next one', async ({ hearthside }) => {
  const { app, home, page } = hearthside
  await app.evaluate(({ shell }) => {
    shell.trashItem = async (path) => process.getBuiltinModule('node:fs').rmSync(path)
  })
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  for (const name of ['a', 'b', 'c']) {
    writeFileSync(join(memory, folder, `${name}.md`), `Note ${name}.`)
    utimesSync(join(memory, folder, `${name}.md`), 1_700_000_000, 1_700_000_000)
  }
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const line = (name: string) => page.getByRole('button', { name: new RegExp(`^${name} `) })
  await line('b').click()
  await page.getByLabel('b.md').fill('A long text')
  await page.getByRole('button', { name: 'Delete a' }).press('Enter')
  await expect(line('a')).toBeHidden()
  await expect(line('b')).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('b.md')).toHaveValue('A long text')
  // Nor when that is folded.
  await page.getByRole('button', { name: 'Delete b' }).press('Enter')
  await expect(line('b')).toBeHidden()
  await expect(line('c')).toBeFocused()
})

test('why a server can’t be added stands in its form, and goes with it', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('button', { name: 'Shared context' }).click()
  const servers = page.getByRole('region', { name: 'MCP servers' })
  const runs = page.getByLabel('Command or address')
  const add = page.getByRole('button', { name: 'Add', exact: true })
  const alert = page.getByRole('alert')
  const refuse = async () => {
    await page.getByRole('button', { name: 'Add server' }).click()
    await page.getByLabel('Name', { exact: true }).fill('some')
    await runs.fill('TOKEN=abc npx some')
    await add.click()
    await expect(alert).toHaveCount(1)
    await expect(servers.locator('form').getByRole('alert')).toContainText('TOKEN')
  }
  await refuse()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(alert).toHaveCount(0)
  await refuse()
  await runs.fill('npx some')
  await add.click()
  await expect(servers.getByRole('listitem')).toContainText('npx some')
  await expect(alert).toHaveCount(0)
})

test('the memory says which notes no chat has opened in a month, and so does the request to tidy up', async ({
  hearthside,
}) => {
  const { home } = hearthside
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const memory = join(home, '.agents/memory')
  const [folder = ''] = readdirSync(memory)
  const long = new Date(Date.now() - 40 * 24 * 3_600_000)
  for (const [name, description] of [
    ['old-import', 'The import before SQLite'],
    ['prices', 'How prices are rounded'],
  ]) {
    const file = join(memory, folder, `${name}.md`)
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n`)
    utimesSync(file, long, long)
  }
  writeFileSync(join(memory, folder, 'MEMORY.md'), '- x\n'.repeat(190))
  const db = new DatabaseSync(join(home, 'data', 'data.db'))
  db.prepare('UPDATE items SET at = ?').run(long.getTime())
  const content = { _tag: 'Tool', name: `Read ${join(memory, folder, 'prices.md')}`, input: '', output: '' }
  db.prepare('INSERT INTO items (threadId, id, json, at) SELECT id, ?, ?, ? FROM threads').run(
    ...(['read', JSON.stringify({ id: 'read', status: 'completed', content }), Date.now()] as const),
  )
  db.close()
  await hearthside.launch()

  const { page } = hearthside
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const old = page.getByRole('button', { name: /^old-import/ })
  await expect(old).toContainText('The import before SQLite')
  await expect(old).toContainText('not opened in 30 days')
  await expect(page.getByRole('button', { name: /^prices/ })).not.toContainText('not opened')
  // The name is whole in the smallest window too.
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 760))
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(640)
  expect(await old.getByTitle('old-import').evaluate((it) => it.scrollWidth - it.clientWidth)).toBe(0)
  await page.getByRole('button', { name: 'Tidy up' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    /No chat in the app has opened these in 30 days: old-import\.md\. That is only a hint/,
  )
})
