import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test'

let dir: string
let app: ElectronApplication
let page: Page

const launch = async () => {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env as Record<string, string>
  app = await _electron.launch({
    args: ['.', `--user-data-dir=${join(dir, 'data')}`],
    env: { ...env, WORKING_TITLE_DRIVER: 'fake' },
  })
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
}
const send = async (text: string) => {
  await page.getByLabel('Message').fill(text)
  await page.getByLabel('Message').press('Enter')
}
const transcript = () => page.getByRole('log')
const sidebar = () => page.getByRole('navigation')
const newThread = async () => {
  await page.getByRole('button', { name: /^New thread in/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New thread' })).toBeVisible()
}

test.beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'working-title-')))
  await launch()
})
test.afterEach(async () => {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
})

test('add a project, chat, and pick up after a restart', async () => {
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, false)
  await expect(page.getByText('Add a project folder to start.')).toBeVisible()
  await pickFolder(dir, true)
  await newThread()
  await send('hello **there**')
  await expect(transcript()).toContainText('Echo: hello there')
  await expect(sidebar()).toContainText('hello **there**')

  await app.close()
  await launch()
  await sidebar().getByRole('button', { name: 'hello **there**' }).click()
  await expect(transcript()).toContainText('Echo: hello there')
  await send('again')
  await expect(transcript()).toContainText('Resumed echo: again')
})

test('approve and decline a command', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('approve this')
  const card = page.getByRole('region', { name: 'Run this command?' })
  await expect(card).toContainText('make test')
  await expect(sidebar()).toContainText('Needs you')
  await card.getByRole('button', { name: 'Allow once' }).click()
  await expect(transcript()).toContainText('You chose accept')
  await expect(card).toBeHidden()

  await send('approve again')
  await card.getByRole('button', { name: 'Decline' }).click()
  await expect(transcript()).toContainText('You chose decline')
  await expect(sidebar()).not.toContainText('Needs you')
})

test('stop a turn, and keep working in another thread meanwhile', async () => {
  await pickFolder(dir, true)
  await newThread()
  await send('wait here')
  await expect(sidebar()).toContainText('Working')
  await newThread()
  await send('second')
  await expect(transcript()).toContainText('Echo: second')
  await sidebar().getByRole('button', { name: 'wait here' }).click()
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
  await sidebar().getByRole('button', { name: 'crash now' }).click()
  await expect(transcript()).toContainText('Resumed echo: still there?')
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
