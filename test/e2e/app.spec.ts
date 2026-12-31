import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { _electron, type ElectronApplication, expect, type Locator, type Page, test } from '@playwright/test'

let dir: string
let app: ElectronApplication
let page: Page

const start = () => {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env as Record<string, string>
  return _electron.launch({
    args: ['-r', join(import.meta.dirname, 'keepTray.cjs'), '.', `--user-data-dir=${join(dir, 'data')}`],
    // The home folder has the user's own instructions and skills.
    env: { ...env, HOME: dir, HEARTHSIDE_DRIVER: 'fake' },
  })
}
const launch = async () => {
  app = await start()
  page = await app.firstWindow()
}

const pickFolder = async (folder: string, trust: boolean) => {
  await app.evaluate(
    ({ dialog }, { folder, trust }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      dialog.showMessageBox = async () => ({ response: trust ? 0 : 1, checkboxChecked: false })
    },
    { folder, trust },
  )
  await page.getByRole('button', { name: 'Add project' }).click()
  // It starts with a chat, or a second one would be made meanwhile.
  if (trust)
    await expect(
      sidebar()
        .getByRole('region', { name: basename(folder) })
        .locator('[aria-current=true]'),
    ).toBeVisible()
}
const send = async (text: string) => {
  await page.getByLabel('Message').fill(text)
  await page.getByLabel('Message').press('Enter')
}
const transcript = () => page.getByRole('log')
const sidebar = () => page.getByRole('navigation')
/** Not its Delete button. */
const row = (title: string) => sidebar().getByRole('button', { name: new RegExp(`^(Claude|Codex) ${title}`) })
const newThread = async () => {
  await page.getByRole('button', { name: 'New chat in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  // It takes the focus a moment later, also from what a test has just given it to.
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
}

test.beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hearthside-')))
  await launch()
})
test.afterEach(async () => {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
})

test('the first page has the command that signs an agent in', async () => {
  const agents = page.getByRole('region', { name: 'Welcome' }).getByRole('listitem')
  await expect(agents.first()).toContainText('Signed in')
  await expect(page.getByText('in a terminal')).toHaveCount(0)
  writeFileSync(join(dir, 'signed-out'), '')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const claude = agents.filter({ hasText: 'Claude' })
  await expect(claude).toContainText('Not signed in')
  await expect(claude).toContainText('Run claude login in a terminal.')
  await claude.getByRole('button', { name: 'Copy the command' }).click()
  await expect(claude.getByRole('button', { name: 'Copied' })).toBeVisible()

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Anthropic' }).click()
  await expect(page.getByText('Run claude login in a terminal.')).toBeVisible()
})

test('add a project, chat, and pick up after a restart', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, false)
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, true)
  await newThread()
  await expect(page.getByPlaceholder('Ask Claude')).toBeVisible()
  await send('hello **there**')
  await expect(transcript()).toContainText('Echo: hello there')
  await expect(sidebar()).toContainText('hello **there**')

  await app.close()
  await launch()
  await row('hello \\*\\*there').click()
  await expect(page.getByPlaceholder('Ask Claude')).toBeVisible()
  await expect(transcript()).toContainText('Echo: hello there')
  await send('again')
  await expect(transcript()).toContainText('Resumed echo: again')
})

test('a new project starts with a chat, one that has chats with its page', async () => {
  await pickFolder(dir, true)
  await expect(page.getByLabel('Message')).toBeFocused()
  await expect(row('New chat')).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'New chat in' })).toHaveAttribute('title', 'New chat')
  await expect(page.getByRole('button', { name: 'Open the folder of' })).toHaveAttribute('title', 'Open the folder')
  await pickFolder(dir, true)
  await expect(page.getByRole('main').getByRole('region', { name: basename(dir) })).toBeVisible()
  await expect(row('New chat')).toHaveCount(1)
})

test('see which subagent asks', async () => {
  await pickFolder(dir, true)
  await newThread()
  const line = 'Asked by the subagent “Check the migrations”'
  await send('approve for a subagent')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await expect(card).toContainText(line)
  await card.getByRole('button', { name: 'Allow once' }).click()
  await send('ask for a subagent')
  await expect(page.getByRole('form', { name: 'Questions' })).toContainText(line)
  await page.getByRole('button', { name: 'Skip' }).click()
  await send('approve this')
  await expect(card).toBeVisible()
  await expect(card).not.toContainText('Asked by')
})

test('approve and decline a command', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  await expect(transcript()).toContainText('“Allow for this session” covers: exactly this command, in this folder')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await expect(card).toContainText(/make test\s*Claude: Runs the tests\s*Needs network access/)
  await expect(sidebar()).toContainText('Needs you')
  await card.getByRole('button', { name: 'Allow once' }).click()
  await expect(transcript()).toContainText('You chose accept')
  await expect(card).toBeHidden()

  await send('approve again')
  await card.getByRole('button', { name: 'Decline' }).click()
  await expect(transcript()).toContainText('You chose decline')
  await expect(sidebar()).not.toContainText('Needs you')
})

test('a card shows a command as it will run, with the whole path of the folder', async () => {
  await pickFolder(dir, true)
  await newThread()
  const card = page.getByRole('region', { name: 'Run this command?' })
  for (const line of [`rm -rf ${dir}/ build`, `cd /tmp/x && node ${dir}/run.js`]) {
    await send(`approve run ${line}`)
    await expect(card.locator('pre')).toHaveText(line)
    await card.getByRole('button', { name: 'Decline' }).click()
    await expect(card).toBeHidden()
  }
})

test('a card says when a command goes on out of sight', async () => {
  await pickFolder(dir, true)
  await newThread()
  const card = page.getByRole('region', { name: 'Run this command?' })
  const more = card.getByRole('button', { name: 'More below' })
  await send(`approve run ls${'\n'.repeat(40)}rm -rf work`)
  await expect(card.getByText('rm -rf work')).toBeInViewport()
  await expect(card.getByText('39 blank lines')).toBeInViewport()
  await expect(more).toBeHidden()
  await card.getByRole('button', { name: 'Decline' }).click()
  await expect(card).toBeHidden()

  await send(`approve run ${'ls\n'.repeat(60)}rm -rf work`)
  await more.click()
  await expect(more).toBeHidden()
  expect(
    await card.locator('pre').evaluate(({ parentElement }) => {
      const box = parentElement?.parentElement
      return box && box.scrollTop > 0 && box.scrollHeight - box.scrollTop - box.clientHeight
    }),
  ).toBeLessThanOrEqual(2)
  await expect(card.getByRole('button', { name: 'Allow once' })).toBeEnabled()
})

test('always allow a command in a project, until it is taken back', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await card.getByRole('button', { name: 'Always allow make test in this project' }).click()
  await expect(transcript().getByText('You chose accept')).toHaveCount(1)

  await send('approve again')
  await expect(transcript().getByText('You chose accept')).toHaveCount(2)

  await sidebar().getByText(basename(dir), { exact: true }).click()
  await expect(page.getByText('an option such as --reset')).toBeVisible()
  await page.getByRole('button', { name: 'Ask again for make test' }).click()
  await expect(page.getByText('Agents ask before they run one')).toBeVisible()
  await sidebar().getByText('approve this').click()
  await send('approve once more')
  await expect(card).toBeVisible()
})

test('stop a turn, and keep working in another thread meanwhile', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('wait here')
  await expect(sidebar()).toContainText('Working')
  await newThread()
  await send('second')
  await expect(transcript()).toContainText('Echo: second')
  await row('wait here').click()
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(sidebar()).not.toContainText('Working')
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
})

test('recover from an agent crash and a page reload', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('crash now')
  await expect(transcript()).toContainText('The fake agent crashed.')
  await expect(sidebar()).toContainText('Failed')
  await send('still there?')
  await expect(transcript()).toContainText('Resumed echo: still there?')
  await page.reload()
  await row('crash now').click()
  await expect(transcript()).toContainText('Resumed echo: still there?')
})

test('keep drafts, the focus and the end of the transcript', async () => {
  const message = page.getByLabel('Message')
  await pickFolder(dir, true)
  await newThread()
  await expect(message).toBeFocused()
  await send('approve this')
  await page.getByRole('button', { name: 'Allow once' }).press('Enter')
  await expect(message).toBeFocused()

  await message.fill('half a thought')
  await newThread()
  await expect(message).toHaveValue('')
  // A paragraph each: the message itself is folded, and the reply has to be long.
  await send(`long\n\n${'line\n\n'.repeat(200)}`)
  await expect(transcript()).toContainText('Echo: long')
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  // Done once the page has noticed, as it always has when a person scrolls.
  await transcript().evaluate(
    (log) =>
      new Promise((resolve) => {
        log.parentElement?.addEventListener('scroll', resolve, { once: true })
        log.parentElement?.scrollTo({ top: 0 })
      }),
  )
  await send('the newest message')
  await expect(page.getByText('Echo: the newest message')).toBeInViewport()

  await row('approve this').click()
  await expect(message).toHaveValue('half a thought')
})

test('choose an agent, a model and how it works for each thread', async () => {
  const model = page.getByRole('button', { name: 'Model:' })
  const effort = page.getByRole('combobox', { name: 'Effort' })
  const [ultracode, fast] = ['Ultracode', 'Fast'].map((name) => page.getByRole('switch', { name })) as [
    Locator,
    Locator,
  ]
  const pick = async (family: string, version: string) => {
    await model.click()
    await page.getByRole('menuitem', { name: family }).hover()
    await page.getByRole('menuitemradio', { name: version, exact: true }).click()
    await expect(page.getByRole('menu', { name: 'Model' })).toBeHidden()
  }
  await pickFolder(dir, true)
  await newThread()
  await expect(model).toHaveText(/Opus 5.6/)
  await expect(effort).toHaveValue('low')
  await expect(fast).toBeHidden()
  await effort.selectOption('max')
  await ultracode.check()
  await pick('Opus', '5.5')
  await send('settings please')
  await expect(transcript()).toContainText(
    '{"model":"opus-5-5","effort":"max","speed":"standard","ultracode":true,"permission":"ask","grants":[]}',
  )

  const permissions = page.getByLabel('Permissions')
  await permissions.selectOption('Edit files')
  await expect(permissions.locator('..')).toHaveAttribute('title', /^Edits files in the project/)
  await pick('Sol', '6')
  await expect(page.getByPlaceholder('Ask Codex')).toBeVisible()
  await expect(permissions.locator('..')).toHaveAttribute('title', /^Edits files and runs commands in the project/)
  await permissions.selectOption('Ask first')
  await expect(ultracode).toBeHidden()
  await expect(effort).toHaveValue('high')
  await fast.check()
  await expect(row('settings please').getByRole('img', { name: 'Codex' })).toBeVisible()
  await send('go on')
  await expect(transcript()).toContainText('Codex takes over.')
  await expect(transcript()).toContainText('User: settings please')

  await newThread()
  await expect(model).toHaveText(/GPT-6-Sol/)
  await expect(fast).not.toBeChecked()
  await send('wait here')
  await expect(model).toBeDisabled()
  await expect(fast).toBeDisabled()
  await row('settings please').click()
  await expect(fast).toBeChecked()
})

test('choose what the agent may do without asking', async () => {
  const permissions = () => page.getByRole('combobox', { name: 'Permissions' })
  await pickFolder(dir, true)
  await newThread()
  await expect(permissions()).toHaveValue('ask')
  await permissions().selectOption('Full access')
  await send('settings please')
  await expect(transcript()).toContainText('"permission":"full"')
  await newThread()
  await expect(permissions()).toHaveValue('ask')
  await permissions().selectOption('Edit files')
  await send('wait here')
  await expect(permissions()).toBeDisabled()
  await app.close()
  await launch()
  await row('wait here').click()
  await expect(permissions()).toHaveValue('edit')
  await row('settings please').click()
  await expect(permissions()).toHaveValue('full')
})

test('show how full the context of a chat is', async () => {
  const context = page.getByTitle('of 200K tokens of context used')
  await pickFolder(dir, true)
  await newThread()
  await send('one')
  await expect(context).toHaveText('20%')
  await expect(context).toHaveAttribute('title', /^40k of/i)
  await send('two')
  await expect(context).toHaveText('40%')
  await page.getByRole('button', { name: 'Model:' }).click()
  await page.getByRole('menuitem', { name: 'Sol' }).hover()
  await page.getByRole('menuitemradio', { name: '6', exact: true }).click()
  // Codex hasn't got the conversation yet.
  await expect(context).toBeHidden()
  await send('three')
  await expect(context).toHaveText('20%')
})

test('show the usage of each account', async () => {
  await pickFolder(dir, true)
  const usage = page.getByRole('list', { name: 'Usage' })
  // The limit that runs out first, not counting those of a single model.
  await expect(usage.getByRole('button', { name: 'Usage of Claude' })).toHaveText('80%')
  await expect(usage.getByRole('button', { name: 'Usage of Codex' })).toHaveText('12%')
  await usage.getByRole('button', { name: 'Usage of Claude' }).click()
  await expect(page.getByRole('region', { name: 'Anthropic' })).toBeVisible()
  const limits = page.getByRole('list', { name: 'Usage of Personal' }).getByRole('listitem')
  await expect(limits).toHaveText([/^5 hours80%resets /, /^Week27%resets /, /^Week · Fable95%$/])
  await page.getByRole('button', { name: 'Back' }).click()

  // A turn that ends while Settings is open counts too.
  await pickFolder(dir, true)
  await newThread()
  await send('hold on')
  await usage.getByRole('button', { name: 'Usage of Claude' }).click()
  await expect(limits.nth(1)).toHaveText(/^Week27%/)
  writeFileSync(join(dir, 'go-on'), '')
  await expect(limits.nth(1)).toHaveText(/^Week28%/)
})

test('see the details of a project', async () => {
  writeFileSync(join(dir, 'AGENTS.md'), 'Be brief.')
  mkdirSync(join(dir, '.agents/skills/tidy'), { recursive: true })
  writeFileSync(join(dir, '.agents/skills/tidy/SKILL.md'), '---\nname: tidy\n---')
  writeFileSync(join(dir, '.agents/mcp.json'), '{"mcpServers":{"docs":{"command":"docs"}}}')
  writeFileSync(join(dir, '.mcp.json'), '{"mcpServers":{"docs":{"command":"other"},"lamp":{"command":"lamp"}}}')
  await pickFolder(dir, true)
  await newThread()
  await send('hello')
  await expect(transcript()).toContainText('Echo: hello')
  await sidebar().getByRole('heading', { level: 2 }).getByRole('button').click()
  const details = page.getByRole('main').getByRole('region', { name: basename(dir) })
  await expect(details.getByRole('button', { name: 'Open the folder' })).toBeVisible()
  await expect(details).toContainText(dir)
  const agents = details.getByRole('listitem')
  await expect(agents).toHaveText([
    /^ClaudeOpus 5.6.*1 chat$/,
    /^CodexGPT-6-Sol.*0 chats$/,
    /^Localqwen3.8:27b0 chats$/,
  ])
  await expect(details).toContainText('InstructionsAGENTS.md')
  await expect(details).toContainText('Skillstidy')
  await expect(details).toContainText('MCP serversdocs, lamp (the project’s)')
  await expect(details).toContainText(/Nothing yet.*Memory/)

  // Agents also read what is above the folder, up to the root of the repo.
  mkdirSync(join(dir, '.git'))
  mkdirSync(join(dir, 'packages/app'), { recursive: true })
  await pickFolder(join(dir, 'packages/app'), true)
  await sidebar().getByRole('button', { name: 'app', exact: true }).click()
  await expect(page.getByRole('main').getByRole('region', { name: 'app' })).toContainText(
    `Instructions${dir}/AGENTS.md`,
  )
  await sidebar()
    .getByRole('button', { name: basename(dir), exact: true })
    .click()
  await details.getByRole('button', { name: 'Rename' }).click()
  await page.keyboard.type('Site')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Site' })).toBeVisible()
  await row('hello').click()
  await expect(transcript()).toContainText('Echo: hello')
})

test('add a second account, use it in a chat, and remove it', async () => {
  const sections = page.getByRole('navigation', { name: 'Settings' })
  const open = async () => {
    await page.getByRole('button', { name: 'Settings' }).click()
    await sections.getByRole('button', { name: 'Anthropic' }).click()
  }
  const back = () => sections.getByRole('button', { name: 'Back' }).click()
  const anthropic = page.getByRole('region', { name: 'Anthropic' })
  const account = (name: string) => anthropic.getByRole('listitem').filter({ hasText: name })
  const model = page.getByRole('button', { name: 'Model:' })
  const warning = page.getByText('also sends this chat’s earlier messages')
  await pickFolder(dir, true)
  await newThread()
  await send('private things')
  await expect(transcript()).toContainText('Echo: private things')
  await expect(model).toHaveText('Opus 5.6')

  await page.getByRole('button', { name: 'Settings' }).click()
  // The sections take the place of the threads.
  await expect(page.getByRole('navigation', { name: 'Chats' })).toBeHidden()
  await expect(sections.getByRole('button', { name: 'OpenAI' })).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('region', { name: 'OpenAI' })).toBeVisible()
  await sections.getByRole('button', { name: 'Local models' }).click()
  await expect(page.getByRole('region', { name: 'Local models' })).toContainText('Ollama')
  await sections.getByRole('button', { name: 'Providers' }).click()
  await expect(sections.getByRole('button', { name: 'Anthropic' })).toBeHidden()
  await sections.getByRole('button', { name: 'Providers' }).click()
  await sections.getByRole('button', { name: 'Anthropic' }).click()
  await expect(page.getByRole('region', { name: 'Local models' })).toBeHidden()
  await expect(account('Personal')).toContainText('me@home.example')
  await expect(account('Personal').getByRole('button', { name: 'Sign in' })).toBeHidden()
  await anthropic.getByRole('button', { name: 'Add account' }).click()
  await expect(anthropic.getByLabel('New name')).toBeFocused()
  await expect(anthropic.getByLabel('New name')).toHaveValue('Work')
  await page.keyboard.type('Acme')
  await page.keyboard.press('Enter')
  await expect(anthropic.getByRole('button', { name: 'Add account' })).toBeHidden()
  await expect(account('Acme')).toContainText('Not signed in')

  await back()
  await model.click()
  const group = page.getByRole('group', { name: 'Claude · Acme' })
  await expect(group).toContainText('Claude is not signed in. Sign in under Settings.')
  await page.keyboard.press('Escape')
  const usage = page.getByRole('button', { name: 'Usage of Claude · Acme' })
  await expect(usage).toBeHidden()

  await open()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await account('Acme').getByRole('button', { name: 'Copy link' }).click()
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('https://example.com/sign-in')
  await account('Acme').getByRole('button', { name: 'Cancel' }).click()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await expect(account('Acme')).toContainText('Waiting for the browser')
  // Leaving cancels it too.
  await back()
  await model.click()
  await expect(group).toContainText('Claude is not signed in. Sign in under Settings.')
  await page.keyboard.press('Escape')
  await open()
  await account('Acme').getByRole('button', { name: 'Sign in' }).click()
  await page.getByLabel('Code', { exact: true }).fill('nonsense')
  await page.getByLabel('Code', { exact: true }).press('Enter')
  await expect(account('Acme')).toContainText('nonsense is not the code.')
  await page.getByLabel('Code', { exact: true }).fill('ok')
  await account('Acme').getByRole('button', { name: 'Send' }).click()
  await expect(account('Acme')).toContainText('me@work.example')
  await expect(page.getByLabel('Code', { exact: true })).toBeHidden()

  await back()
  await expect(model).toHaveText('Opus 5.6 · Personal')
  await expect(usage).toHaveText('Acme12%')
  await expect(warning).toBeHidden()
  await model.click()
  await group.getByRole('menuitem', { name: 'Haiku' }).click()
  await group.getByRole('menuitemradio', { name: '5.5' }).click()
  await expect(model).toHaveText('Haiku 5.5 · Acme')
  await expect(warning).toContainText('to Claude · Acme.')
  await send('settings go on')
  await expect(transcript()).toContainText('Claude · Acme takes over.')
  await expect(transcript()).toContainText('User: private things')
  await expect(warning).toBeHidden()

  await open()
  await expect(account('Acme')).toContainText('me@work.example')
  // Even a cancelled sign-in can end the old login.
  const homes = join(dir, 'data/accounts')
  for (const home of readdirSync(homes)) rmSync(join(homes, home, 'login'), { force: true })
  // The finished sign-in is remembered for a moment, and would end this one.
  await page.waitForTimeout(1_500)
  await account('Acme').getByRole('button', { name: 'Sign in again' }).click()
  await expect(account('Acme')).toContainText('Waiting for the browser')
  await back()
  await expect(usage).toBeHidden()

  await open()
  await account('Acme').getByRole('button', { name: 'Remove Acme' }).click()
  await expect(account('Acme')).toBeHidden()
  await back()
  await expect(model).toHaveText('Account removed')
  await send('still there?')
  await expect(page.getByRole('alert')).toContainText('This account was removed. Pick another one.')
  await expect(page.getByLabel('Message')).toHaveValue('still there?')
  await model.click()
  await page.getByRole('menuitem', { name: 'Haiku' }).click()
  await page.getByRole('menuitemradio', { name: '5.5' }).click()
  await expect(model).toHaveText('Haiku 5.5')
  await expect(page.getByText('also sends what was done meanwhile to Claude.')).toBeVisible()
  await page.getByLabel('Message').press('Enter')
  await expect(transcript()).toContainText('Claude goes on.')
})

test('reach a version in a straight line across other families', async () => {
  const centre = async (role: 'menuitem' | 'menuitemradio', name: string) => {
    const box = await page.getByRole(role, { name, exact: true }).boundingBox()
    if (!box) throw new Error(`${name} is not shown`)
    return [box.x + box.width / 2, box.y + box.height / 2] as const
  }
  const model = page.getByRole('button', { name: 'Model:' })
  await pickFolder(dir, true)
  await newThread()
  await model.click()
  await expect(page.getByRole('menuitemradio', { name: '5.5' })).toBeVisible()
  await page.mouse.move(...(await centre('menuitem', 'Opus 5.6')))
  await page.mouse.move(...(await centre('menuitemradio', '5.5')), { steps: 15 })
  await page.mouse.down()
  await page.mouse.up()
  await expect(model).toHaveText(/Opus 5.5/)
})

test('choose a model with the keyboard, and one of three speeds', async () => {
  const model = page.getByRole('button', { name: 'Model:' })
  await pickFolder(dir, true)
  await newThread()
  await model.focus()
  for (let held = 0; held < 4; held++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(page.getByRole('menuitem', { name: 'Opus' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('menuitem', { name: 'Sol' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(model).toHaveText(/GPT-5.6-Sol/)
  await expect(model).toBeFocused()
  await page.getByText('Ultrafast').click()
  await expect(page.getByRole('radio', { name: 'Ultrafast' })).toBeChecked()
  const effort = page.getByRole('combobox', { name: 'Effort' })
  const ultracode = page.getByRole('switch', { name: 'Ultracode' })
  await expect(page.getByTitle('Codex plans the work and runs many subagents.')).toBeVisible()
  await ultracode.check()
  await expect(effort).toBeDisabled()
  await ultracode.uncheck()
  await expect(effort).toBeEnabled()

  await model.press('Enter')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('menuitem', { name: 'Sol' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(model).toBeFocused()
})

test('collapse a project, delete threads and then the project', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  for (const title of ['third', 'second']) {
    await newThread()
    await send(title)
    await expect(row(title)).toBeVisible()
  }
  await page.mouse.move(600, 300)
  await expect(sidebar().getByRole('button', { name: 'Delete third' })).toHaveCSS('opacity', '1')
  const icons = sidebar().locator('header button[aria-label]:not([aria-expanded])')
  await expect(icons.first()).toHaveAccessibleName(/^New chat in/)
  await expect(icons.nth(1)).toHaveAccessibleName(/^Open the folder/)
  await expect(icons.nth(2)).toHaveAccessibleName(/^Rename/)
  await expect(icons.last()).toHaveAccessibleName(/^Delete/)
  await expect(icons.last()).toHaveCSS('opacity', '1')
  const project = sidebar().getByRole('button', { expanded: true })
  await project.click()
  await expect(row('second')).toBeHidden()
  await expect(sidebar()).toContainText('Needs you')

  await app.close()
  await launch()
  await expect(sidebar().getByRole('button', { expanded: false })).toBeVisible()
  await sidebar().getByRole('button', { expanded: false }).click()
  await row('second').click()

  // The next one moves up under the pointer, but must survive the second click.
  await sidebar().getByRole('button', { name: 'Delete second' }).hover()
  await page.mouse.down()
  await page.mouse.up()
  await expect(row('second')).toBeHidden()
  await page.mouse.down({ clickCount: 2 })
  await page.mouse.up({ clickCount: 2 })
  await page.waitForTimeout(300)
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
  await expect(row('third')).toBeVisible()
  await sidebar().getByRole('button', { name: 'Delete third' }).press('Enter')
  await expect(row('third')).toBeHidden()
  await expect(sidebar().getByRole('button', { name: 'Delete approve this' })).toBeFocused()

  const answer = (response: number) =>
    app.evaluate(({ dialog }, response) => {
      dialog.showMessageBox = async () => ({ response, checkboxChecked: false })
    }, response)
  const remove = sidebar().getByRole('button', { name: `Delete ${basename(dir)}` })
  await answer(1)
  await remove.click()
  await expect(row('approve this')).toBeVisible()
  await answer(0)
  await remove.click()
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add project' })).toBeFocused()
  expect(existsSync(dir)).toBe(true)
})

test('rename threads and projects', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('first')
  const field = page.getByRole('textbox', { name: 'New name' })
  /** The menu is the system's own, so choose from it in the main process. */
  const choose = async (target: Locator, label: string | null) => {
    await app.evaluate(({ Menu }, label) => {
      Menu.prototype.popup = function (options) {
        if (label !== null) this.items.find((item) => item.label === label)?.click()
        options?.callback?.()
      }
    }, label)
    await target.click({ button: 'right' })
    if (label !== null) await expect(field).toBeFocused()
  }

  await choose(row('first'), null)
  // The answer takes a moment.
  await page.waitForTimeout(300)
  await expect(field).toBeHidden()
  await choose(row('first'), 'Rename')
  await expect(field).toHaveValue('first')
  await page.keyboard.type('  Renamed ')
  await page.keyboard.press('Enter')
  await expect(row('Renamed')).toBeFocused()
  await expect(page.getByRole('heading', { level: 1, name: 'Renamed' })).toBeVisible()

  const project = sidebar().getByRole('heading', { level: 2 }).getByRole('button')
  await choose(project, 'Rename')
  await page.keyboard.type('Never')
  await page.keyboard.press('Escape')
  await expect(project).toHaveText(new RegExp(basename(dir)))
  await choose(project, 'Rename')
  await page.keyboard.type('My project')
  // Clicking elsewhere keeps the new name.
  await page.getByLabel('Message').click()
  await expect(project).toHaveText(/My project/)
  await expect(page.getByLabel('Message')).toBeFocused()

  // The buttons stay where they are, so that a double click doesn't hit another one.
  await sidebar().getByRole('button', { name: 'Rename My project' }).dblclick()
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('My project')
  await page.keyboard.type('Our project')
  await sidebar().getByRole('button', { name: 'Rename My project' }).click()
  await expect(field).toHaveValue('Our project')
  await page.keyboard.press('Enter')
  await expect(project).toHaveText(/Our project/)
  await sidebar().getByRole('button', { name: 'Rename Renamed' }).press('Enter')
  await expect(field).toHaveValue('Renamed')
  await page.keyboard.press('Escape')
  await expect(row('Renamed')).toBeFocused()
  await expect(row('')).toHaveCount(1)

  const header = page.getByRole('main').locator('header')
  await expect(header.getByRole('img', { name: 'Claude' })).toBeVisible()
  await expect(header).toHaveText('RenamedOur project')
  const pencil = page.getByRole('main').getByRole('button', { name: 'Rename' })
  // Or a click would drag the window.
  await expect(pencil).toHaveCSS('-webkit-app-region', 'no-drag')
  await page.getByLabel('Message').fill('unsent')
  await pencil.click()
  await expect(field).toHaveCSS('-webkit-app-region', 'no-drag')
  await page.keyboard.type('From the header')
  // Held down: must not send the draft that gets the focus.
  for (let held = 0; held < 4; held++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(row('From the header')).toBeVisible()
  await expect(page.getByLabel('Message')).toBeFocused()
  await expect(page.getByLabel('Message')).toHaveValue('unsent')

  // A second field, opened before the first one's name arrived, must not bring the old name back.
  await pencil.click()
  await page.keyboard.type('Newest name')
  await sidebar().getByRole('button', { name: 'Rename From the header' }).click()
  await expect(field).toHaveValue('Newest name')
  await page.getByLabel('Message').click()
  await expect(row('Newest name')).toBeVisible()
  await page.waitForTimeout(300)
  await expect(row('Newest name')).toBeVisible()

  await app.close()
  await launch()
  await expect(row('Newest name')).toBeVisible()
  await expect(sidebar()).toContainText('Our project')
})

test('rename a chat with /rename', async () => {
  const field = page.getByRole('textbox', { name: 'New name' })
  const message = page.getByLabel('Message')
  await pickFolder(dir, true)
  await newThread()
  await send('/rename  My chat ')
  await expect(row('My chat')).toBeVisible()
  await expect(message).toHaveValue('')
  await expect(message).toBeFocused()
  // Also while the agent works, and the first message doesn't take the name away.
  await send('wait here')
  await expect(sidebar()).toContainText('Working')
  await send('/rename Busy chat')
  await expect(row('Busy chat')).toBeVisible()
  await send('not now')
  await expect(message).toHaveValue('')
  await page.getByRole('button', { name: 'Delete queued' }).click()
  await page.getByRole('button', { name: 'Stop' }).click()

  await send('/rename')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('Busy chat')
  await page.keyboard.type('Third name')
  await page.keyboard.press('Enter')
  await expect(row('Third name')).toBeVisible()
  await expect(message).toBeFocused()
  await expect(transcript()).not.toContainText('/rename')
  await send('/renamed is not a command')
  await expect(transcript()).toContainText('Echo: /renamed is not a command')
})

test('see the installed skills after a slash, and choose one', async () => {
  const message = page.getByLabel('Message')
  const menu = page.getByRole('listbox', { name: 'Commands' })
  const options = menu.getByRole('option')
  await pickFolder(dir, true)
  await newThread()
  await message.press('/')
  await expect(options).toHaveText([/^\/rename/, /^\/btw/, /^\/clear/, /^\/find-skills/, /^\/pdf:pdf.*Claude/])
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await message.press('ArrowDown')
  await message.press('ArrowDown')
  await message.press('ArrowDown')
  await message.press('Enter')
  await expect(message).toHaveValue('/find-skills ')
  await expect(menu).toBeHidden()
  await message.press('Enter')
  await expect(transcript()).toContainText('Echo: /find-skills')

  await message.pressSequentially('/pd')
  await expect(options).toHaveCount(1)
  await message.press('Escape')
  await expect(menu).toBeHidden()
  await expect(message).toHaveValue('/pd')
  await message.press('f')
  await options.first().click()
  await expect(message).toHaveValue('/pdf:pdf ')
  await expect(message).toBeFocused()
  // The agent's own commands aren't listed, and only look like a skill here.
  await message.fill('/skills')
  await expect(options).toHaveText([/^\/find-skills/])
  await message.press('Enter')
  await expect(transcript()).toContainText('Echo: /skills')
  await message.pressSequentially('/skills')
  await message.press('ArrowDown')
  await message.press('Enter')
  await expect(message).toHaveValue('/find-skills ')
  // Paths are no commands.
  await message.fill('/usr/bin')
  await expect(menu).toBeHidden()
})

test('tell an open chat what another one changed in the shared memory', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('one')
  await expect(transcript()).toContainText('Echo: one')
  const memories = join(dir, '.agents/memory')
  const [project = ''] = readdirSync(memories)
  writeFileSync(join(memories, project, 'MEMORY.md'), '- [Colour](colour.md) — teal')
  await send('two')
  await expect(transcript()).toContainText('New or changed: MEMORY.md')
  await expect(transcript()).toContainText('— teal')
  await send('three')
  await expect(transcript()).toContainText('Echo: three')
})

test('let agents change the shared memory without asking, and Claude use your Chrome', async () => {
  const memory = () => page.getByRole('switch', { name: 'Memory' })
  const chrome = () => page.getByRole('switch', { name: 'Chrome' })
  const open = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Permissions' }).click()
  }
  await pickFolder(dir, true)
  await newThread()
  await open()
  await expect(memory()).not.toBeChecked()
  await memory().click()
  await expect(memory()).toBeChecked()
  await expect(chrome()).not.toBeChecked()
  await expect(page.getByText('Claude may use pages in your Chrome, signed in as you.')).toBeVisible()
  await page.getByRole('button', { name: 'Back' }).click()
  await send('settings please')
  await expect(transcript()).toContainText('"permission":"ask","grants":["memory"]')
  await open()
  await chrome().click()
  await expect(chrome()).toBeChecked()
  await page.getByRole('button', { name: 'Back' }).click()
  await send('settings again')
  await expect(transcript()).toContainText('"permission":"ask","grants":["memory","chrome"]')
  await app.close()
  await launch()
  await open()
  await expect(memory()).toBeChecked()
  await expect(chrome()).toBeChecked()
})

test('the sidebar has room for the status, and fits a small window', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  await expect(sidebar()).toContainText('Needs you')
  await sidebar().getByRole('button', { expanded: true }).click()
  await expect(sidebar()).toContainText('Needs you')
  const name = await sidebar().getByText(basename(dir), { exact: true }).boundingBox()
  expect(name?.width).toBeGreaterThan(20)

  const long = join(dir, 'a-project-name-that-is-much-too-long-for-a-small-window')
  mkdirSync(long)
  await pickFolder(long, true)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(700, 500))
  await expect.poll(async () => (await sidebar().boundingBox())?.width).toBeCloseTo(280, 0)
})

test('widen the sidebar to its longest name, up to 40% of the window', async () => {
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? 0)
  const cut = (title: string) =>
    row(title)
      .getByText(title)
      .evaluate((name) => name.scrollWidth > name.clientWidth)
  await pickFolder(dir, true)
  await newThread()
  const before = await width()
  const title = 'wait for a name of about forty letters'
  await send(title)
  await expect(row(title)).toBeVisible()
  expect(await cut(title)).toBe(false)
  const wide = await width()
  expect(wide).toBeGreaterThan(before)
  // The status has its own place, so that it doesn't move everything.
  await expect(sidebar()).toContainText('Working')
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(sidebar()).not.toContainText('Working')
  expect(await width()).toBe(wide)

  const tooLong = 'WWWW '.repeat(11).trim()
  await newThread()
  await send(`/rename ${tooLong}`)
  await expect(row(tooLong)).toBeVisible()
  expect(await cut(tooLong)).toBe(true)
  expect(await width()).toBe(Math.round((await page.evaluate(() => innerWidth)) * 0.4))
  await sidebar()
    .getByRole('button', { name: `Delete ${tooLong}` })
    .click()
  await expect(row(tooLong)).toBeHidden()
  expect(await width()).toBe(wide)
})

test('chats stand a little to the right of their project', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('hello')
  const leftOf = async (icon: Locator) => (await icon.boundingBox())?.x ?? 0
  const chat = await leftOf(sidebar().locator('li svg').first())
  const project = await leftOf(sidebar().locator('header svg').first())
  expect(chat - project).toBeGreaterThan(8)
  expect(chat - project).toBeLessThan(20)
})

test('renaming the longest name moves nothing', async () => {
  const folder = join(dir, 'a-rather-long-project-name-for-a-folder')
  mkdirSync(folder)
  await pickFolder(folder, true)
  await newThread()
  const field = page.getByRole('textbox', { name: 'New name' })
  const rename = sidebar().getByRole('button', { name: 'Rename a-rather' })
  const before = await rename.boundingBox()
  expect((await sidebar().boundingBox())?.width).toBeGreaterThan(250)
  await rename.dblclick()
  await expect(field).toBeFocused()
  await page.keyboard.type('x')
  expect(await rename.boundingBox()).toEqual(before)
})

test('shrink the sidebar when a name gets shorter', async () => {
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? 0)
  await pickFolder(dir, true)
  await newThread()
  await send('a name of about forty letters, so wide')
  await expect(row('a name of')).toBeVisible()
  const wide = await width()
  // From the header, so that both places count.
  await page.getByRole('main').getByRole('button', { name: 'Rename' }).click()
  await page.keyboard.type('short')
  await page.keyboard.press('Enter')
  await expect(row('short')).toBeVisible()
  await expect.poll(width).toBeLessThan(wide)
  const fitted = await width()
  await app.close()
  await launch()
  await expect(row('short')).toBeVisible()
  expect(await width()).toBe(fitted)
})

test('a click that ends a rename still counts when the sidebar shrinks', async () => {
  const width = async () => (await sidebar().boundingBox())?.width ?? 0
  await pickFolder(dir, true)
  await newThread()
  await send('a name of about forty letters, so wide')
  await expect(row('a name of')).toBeVisible()
  const wide = await width()
  await sidebar().getByRole('button', { name: 'Rename a name of' }).click()
  await page.keyboard.type('short')
  await page.getByRole('button', { name: 'New chat in' }).hover()
  await page.mouse.down()
  // Longer than saving a name takes.
  await page.waitForTimeout(300)
  await page.mouse.up()
  await expect(row('New chat')).toBeVisible()
  await expect(row('short')).toBeVisible()
  await expect.poll(width).toBeLessThan(wide)
})

test('go back to an empty chat instead of making another', async () => {
  await pickFolder(dir, true)
  await newThread()
  await page.keyboard.press('Meta+n')
  await page.getByRole('button', { name: 'New chat in' }).click()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toBeFocused()
  await message.fill('for later')
  await expect(row('New chat')).toHaveCount(1)
  // With a draft it is in use.
  await page.keyboard.press('Meta+n')
  await expect(row('New chat')).toHaveCount(2)
  await expect(message).toHaveValue('')
  // Back to the empty one from another chat.
  await row('New chat').last().click()
  await expect(message).toHaveValue('for later')
  await page.keyboard.press('Meta+n')
  await expect(message).toHaveValue('')
  await expect(row('New chat')).toHaveCount(2)
  // One that may do anything is no new chat.
  const permissions = page.getByLabel('Permissions')
  await permissions.selectOption('Full access')
  await row('New chat').last().click()
  await expect(permissions).toHaveValue('ask')
  await page.keyboard.press('Meta+n')
  await expect(row('New chat')).toHaveCount(3)
  await expect(permissions).toHaveValue('ask')
})

test('open a project folder in the file manager', async () => {
  const opened = () => app.evaluate(() => (globalThis as unknown as { opened: Array<string> }).opened)
  await app.evaluate(({ shell }) => {
    const opened: Array<string> = []
    Object.assign(globalThis, { opened })
    shell.openPath = async (path) => {
      opened.push(`open ${path}`)
      return ''
    }
    shell.showItemInFolder = (path) => void opened.push(`show ${path}`)
  })
  const [folder, bundle] = [join(dir, 'website'), join(dir, 'Tool.app')]
  for (const path of [folder, bundle]) {
    mkdirSync(path)
    await pickFolder(path, true)
    await expect(sidebar()).toContainText(basename(path))
  }
  const open = (name: string) => sidebar().getByRole('button', { name: `Open the folder of ${name}` })
  await open('website').click()
  // Opening an app would run it.
  await open('Tool.app').click()
  await expect.poll(opened).toEqual([`open ${folder}`, `show ${bundle}`])
  await page.waitForTimeout(300)
  await expect(page.getByRole('alert')).toBeHidden()

  rmSync(folder, { recursive: true })
  await open('website').click()
  await expect(page.getByRole('alert')).toContainText(`${folder} is not there any more.`)
  expect(await opened()).toHaveLength(2)
})

test('only the list scrolls when there are many threads', async () => {
  await pickFolder(dir, true)
  await newThread()
  for (let count = 2; count <= 30; count++) {
    // One without a draft would be used again.
    await page.getByLabel('Message', { exact: true }).fill('later')
    await page.getByRole('button', { name: 'New chat in' }).click()
    await expect(row('New chat')).toHaveCount(count)
  }
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0)
})

test('move to the menu bar when the window closes, and back', async () => {
  test.skip(process.platform !== 'darwin')
  await pickFolder(dir, true)
  await newThread()
  await send('wait here')
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
  await page.getByLabel('Message').fill('unsent')
  const state = () =>
    app.evaluate(({ app, BrowserWindow }) => ({
      window: BrowserWindow.getAllWindows()[0]?.isVisible(),
      dock: app.dock?.isVisible(),
    }))
  const closeWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  await closeWindow()
  await expect.poll(state).toEqual({ window: false, dock: false })
  await app.evaluate(() => (globalThis as unknown as { tray: Electron.Tray }).tray.emit('click'))
  await expect.poll(state).toEqual({ window: true, dock: true })
  await expect(page.getByLabel('Message')).toHaveValue('unsent')
  await expect(page.getByLabel('Message')).toBeFocused()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()

  // Opened and closed again at once, before a slow Dock icon is there.
  await page.waitForTimeout(1_100)
  await app.evaluate(({ app, BrowserWindow }) => {
    const { dock } = app
    const show = dock?.show.bind(dock)
    if (dock && show)
      dock.show = async () => {
        await show()
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    BrowserWindow.getAllWindows()[0]?.close()
  })
  await expect.poll(state).toEqual({ window: false, dock: false })
  await app.evaluate(async ({ BrowserWindow }) => {
    ;(globalThis as unknown as { tray: Electron.Tray }).tray.emit('click')
    await new Promise((resolve) => setTimeout(resolve, 100))
    BrowserWindow.getAllWindows()[0]?.close()
  })
  await page.waitForTimeout(1_500)
  expect(await state()).toEqual({ window: false, dock: false })
})

test('open Settings, close the window and quit from the menu bar', async () => {
  test.skip(process.platform !== 'darwin')
  /** Opens the menu of the icon, and picks something from it. */
  const pick = (label: string | null) =>
    app.evaluate((_, label) => {
      const shared = globalThis as unknown as { tray: Electron.Tray; trayMenu: Electron.Menu }
      shared.tray.emit('right-click')
      const { items } = shared.trayMenu
      items.find((item) => item.label === label)?.click()
      return items.filter(({ type }) => type !== 'separator').map((i) => `${i.label} ${i.accelerator} ${i.enabled}`)
    }, label)
  const visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  expect(await pick('Close Window')).toEqual([
    'Open null true',
    'Quick Ask… null true',
    'Settings… CmdOrCtrl+, true',
    'Close Window Cmd+W true',
    'Quit Cmd+Q true',
  ])
  await expect.poll(visible).toBe(false)
  expect(await pick('Settings…')).toContain('Close Window Cmd+W false')
  await expect.poll(visible).toBe(true)
  await expect(page.getByRole('navigation', { name: 'Settings' })).toBeVisible()
  // Stays where the user is.
  await page.getByRole('button', { name: 'Permissions' }).click()
  await pick('Settings…')
  await expect(page.getByRole('region', { name: 'Permissions' })).toBeVisible()
  // From a page that has to load again first.
  await page.getByRole('button', { name: 'Back' }).click()
  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    // One that is seen comes back by itself.
    window?.hide()
    window?.webContents.forcefullyCrashRenderer()
  })
  const text = () =>
    app.evaluate(async ({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]?.webContents
      if (!page || page.isCrashed()) return 'crashed'
      return page.executeJavaScript('document.body.innerText').catch(() => 'crashing')
    })
  await expect.poll(text).toBe('crashed')
  await pick('Settings…')
  await expect.poll(text).toContain('Permissions')
  const closed = app.waitForEvent('close')
  await pick('Quit').catch(() => {})
  await closed
})

test('bring back a crashed page when the window is opened again', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const contents = () =>
    app.evaluate(async ({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]?.webContents
      if (!page || page.isCrashed()) return 'crashed'
      return page.executeJavaScript('document.body.innerText').catch(() => 'crashing')
    })
  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    // One that is seen comes back by itself.
    window?.hide()
    window?.webContents.forcefullyCrashRenderer()
  })
  await expect.poll(contents).toBe('crashed')
  await app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(contents).toContain('Add a project folder to start.')
})

test('a page that crashes in view comes back by itself, but not for ever', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const contents = () =>
    app.evaluate(async ({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]?.webContents
      if (!page || page.isCrashed()) return 'crashed'
      return page.executeJavaScript('document.body.innerText').catch(() => 'crashing')
    })
  // Resolves once the app has heard of it.
  const crash = () =>
    app.evaluate(async ({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]?.webContents
      if (!page) throw new Error('No window')
      const gone = new Promise((resolve) => page.once('render-process-gone', resolve))
      page.forcefullyCrashRenderer()
      await gone
    })
  for (const _ of [1, 2, 3]) {
    await crash()
    await expect.poll(contents).toContain('Add a project folder to start.')
  }
  await crash()
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  expect(await contents()).toBe('crashed')
  await app.evaluate(({ app }) => void app.emit('activate'))
  await expect.poll(contents).toContain('Add a project folder to start.')
})

test('a page that crashes while the app is hidden is there when it comes back', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const isVisible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
  // ⌘H. Nothing tells the app when ⌘Tab brings it back.
  await app.evaluate(({ app }) => app.hide())
  await expect.poll(isVisible).toBe(false)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer())
  await expect
    .poll(() =>
      app.evaluate(async ({ BrowserWindow }) => {
        const page = BrowserWindow.getAllWindows()[0]?.webContents
        if (!page || page.isCrashed()) return 'crashed'
        return page.executeJavaScript('document.body.innerText').catch(() => 'crashing')
      }),
    )
    .toContain('Add a project folder to start.')
})

test('say so when the database is damaged', async () => {
  await app.close()
  writeFileSync(join(dir, 'data/data.db'), 'garbage '.repeat(1000))
  app = await start()
  page = await app.firstWindow()
  await expect(page.getByRole('alert')).toContainText('background process stopped')
  await page.getByRole('button', { name: 'Restart' }).click()
  await expect(page.getByRole('button', { name: 'Restart' })).toBeEnabled()
  await expect(page.getByRole('alert')).toContainText('background process stopped')
  expect(readFileSync(join(dir, 'data/logs/backend.log'), 'utf8')).toMatch(/could not start: \w*Error/)
})

test('say so when a full disk keeps everything from starting', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  const script = join(dir, 'full.cjs')
  writeFileSync(script, 'process.exit(28)')
  const pid = await app.evaluate(({ app, utilityProcess }, script) => {
    const { fork } = utilityProcess
    utilityProcess.fork = () => fork(script)
    return app.getAppMetrics().find(({ name }) => name === 'Hearthside backend')?.pid
  }, script)
  process.kill(pid ?? 0, 'SIGKILL')
  await expect(page.getByRole('alert')).toContainText('Agents and terminals stopped')
  await page.getByRole('button', { name: 'Restart' }).click()
  await expect(page.getByRole('alert')).toContainText('The disk is full. Free some space')
  // It is gone before a new page asks for it.
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('The disk is full. Free some space')
})

test('the page is locked down', async () => {
  expect(await page.evaluate(() => typeof (globalThis as Record<string, unknown>).require)).toBe('undefined')
  expect(
    await page.evaluate(() =>
      fetch('https://example.com').then(
        () => 'loaded',
        () => 'blocked',
      ),
    ),
  ).toBe('blocked')
  const missing = await page.evaluate(() =>
    fetch('app://ui/../../package.json').then(
      (r) => r.status,
      () => 'blocked',
    ),
  )
  expect([404, 'blocked']).toContain(missing)
})
